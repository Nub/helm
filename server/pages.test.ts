import { SCRATCH } from './testenv.ts';
// Paged lists (pages.ts): the project state carries the first page of each history list with totals and cursors; the
// endpoints walk the rest newest first with no gaps or repeats, a row added while paging never shifts the pages after
// it, and JSON answers are compressed for browsers that accept it (compress.ts). `node --test server/pages.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const P = await import('./pages.ts');
const { registerCompression } = await import('./compress.ts');

const app = Fastify();
registerCompression(app);
P.registerPageApi(app, (reply, msg, code = 400) => reply.code(code).send({ error: msg }));
await app.ready();

const N = 75;
function setup() {
  const pid = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', pid, 'pages', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < N; i++) {
    // Pairs share a time, so the id must break ties for the cursor to be exact.
    const at = t0 + Math.floor(i / 2) * 1000;
    db.run("INSERT INTO tasks (id, project_id, title, state, kind, created_at, updated_at) VALUES (?, ?, ?, 'done', 'task', ?, ?)", `task_${pid}_${String(i).padStart(3, '0')}`, pid, `Done ${i}`, at, at);
    db.run("INSERT INTO agents (id, project_id, role_id, name, model, status, task, last_result, created_at, updated_at) VALUES (?, ?, 'builder', ?, 'm', 'closed', ?, '', ?, ?)", `ag_${pid}_${String(i).padStart(3, '0')}`, pid, `Builder ${i}`, i === 0 ? 'x'.repeat(5000) : `brief ${i}`, at, at);
    db.run("INSERT INTO journal (project_id, kind, title, ts) VALUES (?, ?, ?, ?)", pid, i % 3 ? 'status' : 'decision', `Entry ${i}`, at);
    db.run("INSERT INTO previews (id, project_id, kind, title, content, created_at) VALUES (?, ?, 'markdown', ?, ?, ?)", `pv_${pid}_${String(i).padStart(3, '0')}`, pid, `Preview ${i}`, i === 1 ? 'y'.repeat(9000) : 'short', at);
  }
  for (const st of ['active', 'scheduled']) db.run("INSERT INTO tasks (id, project_id, title, state, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'task', ?, ?)", db.newId('task'), pid, st, st, t0, t0);
  return pid;
}

/** Every row of a list, page after page from the endpoint, starting at the state's cursor (or none). */
async function walk(url: string, field: string, first: string | null | undefined, onPage?: (n: number) => void) {
  const ids: (string | number)[] = [];
  let cursor = first;
  let n = 0;
  while (cursor !== null) {
    const r = await app.inject({ method: 'GET', url: `${url}${url.includes('?') ? '&' : '?'}${cursor ? `before=${encodeURIComponent(cursor)}` : ''}` });
    assert.equal(r.statusCode, 200, r.body);
    const d = r.json();
    ids.push(...d[field].map((x: any) => x.id));
    cursor = d.cursor;
    onPage?.(++n);
  }
  return ids;
}

test('the state carries every open task and the newest closed ones, with totals and cursors', () => {
  const pid = setup();
  const s = structure.defaultStructure();
  const first = P.firstLists(pid, s);
  const closed = first.tasks.filter((t) => t.state === 'done');
  assert.equal(closed.length, P.FIRST_PAGE);
  assert.equal(first.tasks.filter((t) => t.state !== 'done').length, 2, 'open tasks are all there');
  assert.equal(first.counts.tasks_closed, N);
  assert.equal(first.counts.agents_past, N);
  assert.equal(first.counts.journal, N);
  assert.equal(first.counts.previews, N);
  assert.equal(first.agents.length, P.FIRST_PAGE);
  assert.equal(first.journal.length, P.FIRST_PAGE);
  assert.equal(first.previews.length, P.FIRST_PAGE);
  // Newest first: the highest-numbered rows.
  assert.deepEqual(first.journal.slice(0, 2).map((j) => j.title), ['Entry 74', 'Entry 73']);
  for (const k of ['tasks_closed', 'agents_past', 'journal', 'previews'] as const) assert.ok(first.cursors[k], k);
});

test('each list pages from the state cursor to the end with no gaps or repeats', async () => {
  const pid = setup();
  const first = P.firstLists(pid, structure.defaultStructure());
  const lists = [
    { url: `/api/projects/${pid}/tasks/closed`, field: 'tasks', first: first.tasks.filter((t) => t.state === 'done').map((t) => t.id), cursor: first.cursors.tasks_closed },
    { url: `/api/projects/${pid}/agents/past`, field: 'agents', first: first.agents.map((a) => a.id), cursor: first.cursors.agents_past },
    { url: `/api/projects/${pid}/journal`, field: 'entries', first: first.journal.map((j) => j.id), cursor: first.cursors.journal },
    { url: `/api/projects/${pid}/previews`, field: 'previews', first: first.previews.map((p) => p.id), cursor: first.cursors.previews },
  ];
  for (const l of lists) {
    const rest = await walk(l.url, l.field, l.cursor);
    const all = [...l.first, ...rest];
    assert.equal(all.length, N, l.url);
    assert.equal(new Set(all).size, N, `${l.url}: no repeats`);
  }
  // From the start (no cursor) the endpoint itself walks them all too, with the total.
  const r = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/tasks/closed?limit=10` })).json();
  assert.equal(r.tasks.length, 10);
  assert.equal(r.total, N);
  assert.equal((await walk(`/api/projects/${pid}/journal?limit=7`, 'entries', undefined)).length, N);
});

test('a row added while paging does not shift or repeat the pages after it', async () => {
  const pid = setup();
  const seen = await walk(`/api/projects/${pid}/journal?limit=10`, 'entries', undefined, (n) => {
    // After the first page, three new entries arrive (newest): the next pages carry on where the cursor said.
    if (n === 1) for (let i = 0; i < 3; i++) db.run("INSERT INTO journal (project_id, kind, title, ts) VALUES (?, 'note', 'new', ?)", pid, db.now() + i);
  });
  assert.equal(seen.length, N, 'the old entries, each once');
  assert.equal(new Set(seen).size, N);
  // A closed task changed meanwhile moves to the first page; the pages after the cursor do not repeat it.
  const p1 = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/tasks/closed?limit=10` })).json();
  const moved = `task_${pid}_005`;
  db.run('UPDATE tasks SET updated_at = ? WHERE id = ?', db.now(), moved);
  const rest = await walk(`/api/projects/${pid}/tasks/closed?limit=10`, 'tasks', p1.cursor);
  assert.ok(!rest.includes(moved), 'not repeated below');
  const top = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/tasks/closed?limit=1` })).json();
  assert.equal(top.tasks[0].id, moved, 'on the first page now');
});

test('filters and counts: journal by kind, past agents by search, previews by task', async () => {
  const pid = setup();
  const decisions = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/journal?kind=decision&limit=5` })).json();
  assert.equal(decisions.total, Math.ceil(N / 3));
  assert.ok(decisions.entries.every((j: any) => j.kind === 'decision'));
  assert.equal((await walk(`/api/projects/${pid}/journal?kind=decision&limit=5`, 'entries', undefined)).length, Math.ceil(N / 3));
  const found = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/agents/past?q=${encodeURIComponent('Builder 7')}` })).json();
  // Every word somewhere (as the old filter did): "7" in 7, 17, 27 ... 67 and 70 to 74.
  assert.equal(found.total, 12);
  db.run('UPDATE previews SET task_id = ? WHERE id IN (?, ?)', `task_${pid}_000`, `pv_${pid}_000`, `pv_${pid}_002`);
  const own = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/previews?task=task_${pid}_000` })).json();
  assert.deepEqual(own.previews.map((p: any) => p.id), [`pv_${pid}_002`, `pv_${pid}_000`]);
  assert.equal(own.total, 2);
  assert.equal(own.cursor, null);
});

test('large fields are cut in lists and whole on their own', async () => {
  const pid = setup();
  const pages = await app.inject({ method: 'GET', url: `/api/projects/${pid}/previews?limit=100` });
  const big = pages.json().previews.find((p: any) => p.id === `pv_${pid}_001`);
  assert.equal(big.content, null);
  assert.equal(big.content_cut, true);
  const whole = (await app.inject({ method: 'GET', url: `/api/previews/pv_${pid}_001` })).json().preview;
  assert.equal(whole.content.length, 9000);
  const agents = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/agents/past?limit=100` })).json().agents;
  const a0 = agents.find((a: any) => a.id === `ag_${pid}_000`);
  assert.equal(a0.cut, true);
  assert.ok(a0.task.length <= 600);
  assert.equal(a0.knowledge_seen, undefined, 'bookkeeping left out');
  assert.equal((await app.inject({ method: 'GET', url: '/api/projects/pr_nope/journal' })).statusCode, 404);
});

test('JSON answers are compressed when the browser accepts it', async () => {
  const pid = setup();
  const url = `/api/projects/${pid}/tasks/closed?limit=50`;
  const plain = await app.inject({ method: 'GET', url });
  assert.equal(plain.headers['content-encoding'], undefined);
  const gz = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.ok(gz.rawPayload.length < plain.rawPayload.length / 3, `${gz.rawPayload.length} vs ${plain.rawPayload.length}`);
  assert.deepEqual(JSON.parse(gunzipSync(gz.rawPayload).toString()), plain.json());
  const br = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip, deflate, br' } });
  assert.equal(br.headers['content-encoding'], 'br');
  // Small answers go as they are.
  const small = await app.inject({ method: 'GET', url: '/api/projects/pr_nope/journal', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(small.headers['content-encoding'], undefined);
});

test('the web app\'s scripts are sent compressed, made once and kept', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { brotliDecompressSync } = await import('node:zlib');
  const { registerWeb } = await import('./web.ts');
  const root = mkdtempSync(join(SCRATCH, 'web-'));
  mkdirSync(join(root, 'assets'));
  const js = 'console.log("hello");\n'.repeat(500);
  writeFileSync(join(root, 'assets', 'a.js'), js);
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const web = Fastify();
  registerWeb(web, root);
  await web.ready();
  const br = await web.inject({ method: 'GET', url: '/assets/a.js', headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(brotliDecompressSync(br.rawPayload).toString(), js);
  assert.ok(br.rawPayload.length < js.length / 10);
  const plain = await web.inject({ method: 'GET', url: '/assets/a.js' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body, js);
  // Revalidation still answers 304 whatever the encoding.
  const again = await web.inject({ method: 'GET', url: '/assets/a.js', headers: { 'accept-encoding': 'br', 'if-none-match': String(br.headers.etag) } });
  assert.equal(again.statusCode, 304);
});
