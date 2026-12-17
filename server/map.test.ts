import { SCRATCH } from './testenv.ts';
// The Project map (map.ts, mapapi.ts): the automatic layout, pins and Auto-arrange, arrows, the since-filter and the
// live tile fields. `node --test server/map.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const structure = await import('./structure.ts');
const map = await import('./map.ts');
const ideas = await import('./ideas.ts');

const app = Fastify();
registerApi(app);
await app.ready();
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, payload: payload as any, headers: { cookie } });
  return { status: r.statusCode, body: r.body ? r.json() : null };
};

const HOUR = 3_600_000;
const T0 = db.now();

function project() {
  const pid = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', pid, 'map', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), T0, T0);
  return pid;
}
function section(pid: string, name: string, position: number, parent: string | null = null) {
  const id = db.newId('sec');
  db.run('INSERT INTO doc_sections (id, project_id, name, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', id, pid, name, parent, position, T0, T0);
  return id;
}
function entry(pid: string, sec: string | null, title: string, importance = 3) {
  const id = db.newId('doc');
  db.run("INSERT INTO docs (id, project_id, kind, title, summary, section_id, importance, created_at, updated_at) VALUES (?,?,'entry',?,?,?,?,?,?)", id, pid, title, `${title} holds`, sec, importance, T0, T0);
  return id;
}
function task(pid: string, title: string, doc: string | null, state = 'waiting', position = 0, extra: { finished?: number; description?: string; ticks?: number[] } = {}) {
  const id = db.newId('task');
  db.run(
    "INSERT INTO tasks (id, project_id, kind, title, description, state, position, doc_id, done_when_ticks, finished_at, created_at, updated_at) VALUES (?,?,'task',?,?,?,?,?,?,?,?,?)",
    id, pid, title, extra.description ?? '', state, position, doc, JSON.stringify(extra.ticks ?? []), extra.finished ?? null, T0, extra.finished ?? T0,
  );
  return id;
}

test('layout: regions in reading order, entries in Spec order, tiles stacked under their entry in queue order', () => {
  const pid = project();
  const combat = section(pid, 'Combat', 1);
  const look = section(pid, 'World look', 2);
  const weapons = section(pid, 'Weapons', 1, combat);
  const melee = entry(pid, combat, 'Melee', 3);
  const blades = entry(pid, combat, 'Blades', 5); // higher importance: first
  const alert = entry(pid, look, 'Raid alert');
  const bow = entry(pid, weapons, 'Bow');
  const second = task(pid, 'Second', melee, 'waiting', 2);
  const first = task(pid, 'First', melee, 'active', 1);
  const loose = task(pid, 'Loose', null);
  task(pid, 'Dropped', melee, 'dropped');

  const v = map.mapView(pid);
  assert.deepEqual(v.regions.map((r) => r.title), ['Combat', 'Combat / Weapons', 'World look', 'Unlinked']);
  const e = new Map(v.entries.map((x) => [x.id, x]));
  const t = new Map(v.tiles.map((x) => [x.id, x]));
  assert.ok(e.get(blades)!.y < e.get(melee)!.y, 'more important entry first');
  assert.ok(e.get(bow)!.x > e.get(melee)!.x && e.get(alert)!.x > e.get(bow)!.x, 'columns left to right');
  assert.ok(t.get(first)!.y > e.get(melee)!.y && t.get(second)!.y > t.get(first)!.y, 'queue order under the entry');
  assert.ok(t.get(first)!.x > e.get(melee)!.x, 'tiles indented');
  assert.equal(v.tiles.length, 3, 'dropped tasks are left out');
  assert.equal(t.get(loose)!.x, v.regions[3].x + map.L.pad, 'unlinked tiles start at the region edge');
  // The whole map sits left of the Ideas board.
  for (const r of v.regions) assert.ok(r.x + r.w <= map.L.right);
  // Deterministic: the same input gives the same places.
  assert.deepEqual(map.mapView(pid).tiles.map((x) => [x.x, x.y]), v.tiles.map((x) => [x.x, x.y]));
  // A region holds its entries and tiles.
  const reg = v.regions[0];
  for (const x of [e.get(melee)!, t.get(second)!]) assert.ok(x.y + x.h <= reg.y + reg.h && x.x + x.w <= reg.x + reg.w);
});

test('layoutMap wraps into rows of columns, each row below the tallest region of the last', () => {
  const regions = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}`, title: `R${i}`, entries: [`e${i}`] }));
  const tiles = new Map([['e0', ['t0', 't1', 't2']]]);
  const l = map.layoutMap({ regions, tiles });
  assert.equal(l.regions[5].x, l.regions[0].x);
  assert.equal(l.regions[5].y, l.regions[0].y + l.regions[0].h + map.L.rowGap, 'row 2 starts below the tallest region of row 1');
  assert.ok(l.regions[0].h > l.regions[1].h);

  // A region without entry cards (Unlinked) is a full-width grid below the columns.
  const many = Array.from({ length: 20 }, (_, i) => `u${i}`);
  const w = map.layoutMap({ regions: [...regions.slice(0, 2), { id: 'un', title: 'Unlinked', entries: ['un'] }], tiles: new Map([['un', many]]), cardless: new Set(['un']) });
  const un = w.regions[2];
  assert.equal(un.x, w.regions[0].x);
  assert.equal(un.x + un.w, w.regions[1].x + w.regions[1].w, 'as wide as the columns');
  assert.ok(un.y >= w.regions[0].y + w.regions[0].h);
  const perRow = new Set(many.map((t) => w.tiles.get(t)!.y)).size;
  assert.ok(perRow < many.length && perRow > 1, 'tiles wrap into rows');
  for (const t of many) assert.ok(w.tiles.get(t)!.y + w.tiles.get(t)!.h <= un.y + un.h && w.tiles.get(t)!.x + w.tiles.get(t)!.w <= un.x + un.w);
});

test('pins: a dragged entry moves with its unpinned tiles, a pinned tile stays; Auto-arrange clears them; both persist', async () => {
  const pid = project();
  const sec = section(pid, 'A', 1);
  const doc = entry(pid, sec, 'E');
  const t1 = task(pid, 'T1', doc, 'waiting', 1);
  const t2 = task(pid, 'T2', doc, 'waiting', 2);
  const auto = map.mapView(pid);
  const at = (v: any, id: string) => [...v.entries, ...v.tiles].find((x: any) => x.id === id);

  assert.equal((await call('PUT', `/api/projects/${pid}/map/pins/${t2}`, { x: 900, y: 900 })).status, 200);
  const e0 = at(auto, doc);
  assert.equal((await call('PUT', `/api/projects/${pid}/map/pins/${doc}`, { x: e0.x + 100, y: e0.y + 50 })).status, 200);
  const v = (await call('GET', `/api/projects/${pid}/map`)).body;
  assert.deepEqual([at(v, doc).x, at(v, doc).y, at(v, doc).pinned], [e0.x + 100, e0.y + 50, true]);
  assert.deepEqual([at(v, t1).x, at(v, t1).y, at(v, t1).pinned], [at(auto, t1).x + 100, at(auto, t1).y + 50, false], 'unpinned tile follows its entry');
  assert.deepEqual([at(v, t2).x, at(v, t2).y, at(v, t2).pinned], [900, 900, true]);

  assert.equal((await call('PUT', `/api/projects/${pid}/map/pins/nothing`, { x: 1, y: 1 })).status, 400, 'only entries and tasks pin');
  assert.equal((await call('PUT', `/api/projects/${pid}/map/pins/${t1}`, { x: 'a', y: 1 })).status, 400);

  assert.equal((await call('DELETE', `/api/projects/${pid}/map/pins`)).body.cleared, 2);
  const back = map.mapView(pid);
  assert.deepEqual(back.tiles.map((x) => [x.x, x.y, x.pinned]), auto.tiles.map((x) => [x.x, x.y, false]));
});

test('arrows join any two canvas items, survive reloads, go with a deleted card; frames link to the task they became', async () => {
  const pid = project();
  const doc = entry(pid, null, 'E');
  const t = task(pid, 'T', doc);
  const card = ideas.createCard(pid, { kind: 'note', text: 'n', x: 10, y: 10 }) as any;
  const frame = ideas.createFrame(pid, { name: 'F', x: 0, y: 0, w: 400, h: 300 }) as any;

  const a = await call('POST', `/api/projects/${pid}/map/arrows`, { from: card.id, to: t });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal((await call('POST', `/api/projects/${pid}/map/arrows`, { from: frame.id, to: doc })).status, 200);
  assert.equal((await call('POST', `/api/projects/${pid}/map/arrows`, { from: card.id, to: t })).body.id, a.body.id, 'the same arrow once');
  assert.equal((await call('POST', `/api/projects/${pid}/map/arrows`, { from: card.id, to: card.id })).status, 400);
  assert.equal((await call('POST', `/api/projects/${pid}/map/arrows`, { from: card.id, to: 'elsewhere' })).status, 400);
  const other = project();
  assert.equal((await call('POST', `/api/projects/${other}/map/arrows`, { from: card.id, to: t })).status, 400, 'not across projects');

  let v = (await call('GET', `/api/projects/${pid}/map`)).body;
  assert.deepEqual(v.arrows.map((x: any) => [x.from, x.to]), [[card.id, t], [frame.id, doc]]);
  ideas.deleteCard(ideas.getCard(card.id)!);
  v = map.mapView(pid);
  assert.deepEqual(v.arrows.map((x: any) => x.from), [frame.id]);
  assert.equal((await call('DELETE', `/api/map/arrows/${v.arrows[0].id}`)).status, 200);
  assert.equal(map.mapView(pid).arrows.length, 0);

  // The frame's discussion became task T in place: the frame links to it.
  db.run('UPDATE idea_frames SET discussion_id = ? WHERE id = ?', t, frame.id);
  assert.deepEqual(map.mapView(pid).links, [{ from: frame.id, to: t }]);
});

test('done tasks: the since-filter hides older ones and persists; recent ones are marked; tiles carry their live line', async () => {
  const pid = project();
  const doc = entry(pid, null, 'E');
  const fresh = task(pid, 'Fresh', doc, 'done', 0, { finished: T0 - 2 * HOUR });
  const week = task(pid, 'Week', doc, 'done', 0, { finished: T0 - 3 * 24 * HOUR });
  const old = task(pid, 'Old', doc, 'done', 0, { finished: T0 - 30 * 24 * HOUR });
  const run = task(pid, 'Run', doc, 'active', 1, { description: 'x\n\n## Done when\n1. a\n2. b\n3. c\n', ticks: [1, 2, 9] });
  const sched = task(pid, 'Sched', doc, 'scheduled', 2);
  const asks = task(pid, 'Asks', doc, 'waiting', 3);
  db.run("INSERT INTO inbox (id, project_id, kind, title, task_id, status, created_at) VALUES (?,?,'question','Q?',?,'open',?)", db.newId('in'), pid, asks, T0);
  db.run('UPDATE tasks SET status_summary = ? WHERE id = ?', 'Building the map\nmore', run);
  db.run("INSERT INTO previews (id, project_id, kind, title, file, task_id, created_at) VALUES (?,?,'image','shot','a.png',?,?)", db.newId('pv'), pid, run, T0);

  const ids = (v: any) => v.tiles.map((x: any) => x.id);
  let v = map.mapView(pid, T0);
  assert.equal(v.since, '7d');
  assert.deepEqual(ids(v), [run, sched, asks, fresh, week], 'open in queue order, then done newest first; older than 7 days hidden');
  const tile = (id: string) => v.tiles.find((x: any) => x.id === id)!;
  assert.equal(tile(fresh).recent, true);
  assert.equal(tile(week).recent, false);
  assert.deepEqual(tile(run).done_when, { total: 3, ticked: 2 });
  assert.deepEqual([tile(run).now, tile(run).tone], ['Building the map', 'run']);
  assert.equal(tile(run).thumb?.file, 'a.png');
  assert.deepEqual([tile(asks).now, tile(asks).tone], ['waiting on you', 'you']);
  assert.equal(tile(sched).now, 'scheduled');
  assert.equal(tile(fresh).tone, 'done');

  assert.equal((await call('PUT', `/api/projects/${pid}/map/prefs`, { since: '1d' })).status, 200);
  v = map.mapView(pid, T0);
  assert.deepEqual(ids(v), [run, sched, asks, fresh]);
  assert.equal((await call('PUT', `/api/projects/${pid}/map/prefs`, { since: 'all' })).status, 200);
  assert.deepEqual(ids(map.mapView(pid, T0)), [run, sched, asks, fresh, week, old]);
  assert.equal((await call('PUT', `/api/projects/${pid}/map/prefs`, { since: 'forever' })).status, 400);
  assert.equal(map.getSince(pid), 'all');
});
