import { SCRATCH } from './testenv.ts';
// Shared host resources (hosts.ts "resources, the queue and leases"): one FIFO queue across projects with grants that
// wake the next agent, leases that cover several commands and end on release, idle, stop or expiry, no hold-and-wait,
// and the GPU-without-a-lease flag. `node --test server/hosts.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const cmd = await import('./commands.ts');
const { workInHand } = await import('./busy.ts');
const { parseUnixStats } = await import('./hoststats.ts');

const USER = { author: 'user' as const, name: 'You' };
const MIN = 60_000;
db.freezeClock();

const notes: { to: string; text: string }[] = [];
hosts.onHostNote((to, text) => void notes.push({ to, text }));

/** A project with a builder on an Active task, sharing `box` (made by the first call). */
function project(name: string, box?: any) {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const p = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(p);
  const builder = runtime.createAgent(p, director, s.roles.find((r) => r.id === 'builder')!, `Builder ${name}`, 'Render.');
  const t = tasks.createTask(id, { title: `Render ${name}`, state: 'active', origin: 'director', description: 'Render.', driver_agent_id: builder.id } as any, USER);
  db.run("UPDATE agents SET task_id = ?, status = 'working' WHERE id = ?", t.id, builder.id);
  if (!box) {
    box = hosts.createHost({ name: `gpubox-${id}`, ssh_target: 'user@192.0.2.7', purpose: 'GPU', notes: '', exclusive: 0 });
    hosts.setHostResources(box.id, [{ name: 'gpu', slots: 1 }]);
  }
  hosts.attachHost(id, box.id);
  return { p, builder, t, box, director };
}
const agent = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
const gpuHolders = (boxId: string) => db.all("SELECT agent_id FROM host_claims WHERE host_id = ? AND resource = 'gpu'", boxId).map((r) => r.agent_id);
const status = (id: string, s: string) => db.run('UPDATE agents SET status = ? WHERE id = ?', s, id);

test('two projects ask for the same GPU: the second queues and is woken with the grant when the first releases', () => {
  const a = project('alpha');
  const b = project('beta', a.box);
  const c = project('gamma', a.box);
  notes.length = 0;
  const got = hosts.claimHost(a.builder.id, a.box.name, 'Rendering the forest', false, { resource: 'gpu' });
  assert.ok('ok' in got && !got.queued && /You hold .* GPU/.test(got.ok), JSON.stringify(got));
  const qb = hosts.claimHost(b.builder.id, a.box.name, 'Training', false, { resource: 'gpu' });
  assert.ok('ok' in qb && qb.queued && /1st in line/.test(qb.ok) && /Builder alpha/.test(qb.ok), JSON.stringify(qb));
  const qc = hosts.claimHost(c.builder.id, a.box.name, 'Baking', false, { resource: 'gpu', leaseMinutes: 10 });
  assert.ok('ok' in qc && qc.queued && /2nd in line/.test(qc.ok));
  assert.equal(hosts.queuePlace(c.builder.id)?.place, 2);
  assert.equal(hosts.queuePlace(c.builder.id)?.label, `${a.box.name} GPU`);
  // The Hosts view: holder and queue in order, across projects.
  const view = hosts.allHostViews().find((h) => h.id === a.box.id)!;
  const gpu = view.resources.find((r: any) => r.name === 'gpu');
  assert.deepEqual(gpu.holders.map((h: any) => [h.agent_name, h.project_name, h.task_title]), [['Builder alpha', 'alpha', 'Render alpha']]);
  assert.deepEqual(gpu.queue.map((q: any) => q.project_name), ['beta', 'gamma']);
  // Release: the head is granted and told; the third moves up.
  assert.ok('ok' in hosts.releaseHost(a.builder.id, a.box.name));
  assert.deepEqual(gpuHolders(a.box.id), [b.builder.id]);
  assert.equal(notes.filter((n) => n.to === b.builder.id && /Your turn: you hold .* GPU now \(Training\)/.test(n.text)).length, 1);
  assert.equal(hosts.queuePlace(c.builder.id)?.place, 1);
  // A queued agent that stops leaves the queue; nobody is left waiting on it.
  hosts.releaseAgentClaims(c.builder.id);
  assert.equal(hosts.queuePlace(c.builder.id), null);
  hosts.releaseHost(b.builder.id);
  assert.deepEqual(gpuHolders(a.box.id), []);
});

test('a lease covers several commands in a row and is renewed while one runs; it ends on expiry', () => {
  const a = project('lease');
  notes.length = 0;
  const me = agent(a.builder.id);
  hosts.claimHost(me.id, a.box.name, 'Renders', false, { resource: 'gpu', leaseMinutes: 10 });
  cmd.commandStarted(me, me, 'r1', { command: 'render scene1', run_in_background: true });
  assert.equal(cmd.runningCommands(a.t.id)[0].host_name, a.box.name, 'bound to the lease');
  db.advanceClock(15 * MIN);
  hosts.sweepLeases();
  assert.deepEqual(gpuHolders(a.box.id), [me.id], 'renewed past its 10 min while the bound command runs');
  cmd.commandEnded('r1', 'notification');
  cmd.commandStarted(me, me, 'r2', { command: 'render scene2', run_in_background: true });
  db.advanceClock(3 * MIN);
  hosts.sweepLeases();
  cmd.commandEnded('r2', 'notification');
  assert.deepEqual(gpuHolders(a.box.id), [me.id], 'the second command ran under the same lease');
  // Working (mid-turn) but nothing bound: the lease runs out.
  db.advanceClock(11 * MIN);
  hosts.sweepLeases();
  assert.deepEqual(gpuHolders(a.box.id), []);
  assert.match(notes.find((n) => n.to === me.id)?.text ?? '', /lease on .* GPU ended: its 10 min ran out/);
});

test('a lease ends when its agent idles 5 min with nothing running, and when it stops', () => {
  const a = project('idle');
  const b = project('next', a.box);
  notes.length = 0;
  hosts.claimHost(a.builder.id, a.box.name, 'Render', false, { resource: 'gpu' });
  hosts.claimHost(b.builder.id, a.box.name, 'Render', false, { resource: 'gpu' });
  status(a.builder.id, 'idle');
  hosts.sweepLeases();
  db.advanceClock(4 * MIN);
  hosts.sweepLeases();
  assert.deepEqual(gpuHolders(a.box.id), [a.builder.id], 'not before 5 min');
  db.advanceClock(1 * MIN);
  hosts.sweepLeases();
  assert.deepEqual(gpuHolders(a.box.id), [b.builder.id], 'idle 5 min: the next in line has it');
  assert.match(notes.find((n) => n.to === a.builder.id)?.text ?? '', /nothing running for 5 min\. It went to the next in line/);
  // Stopped (runtime.ts releases an interrupted agent's claims; the sweep does too).
  status(b.builder.id, 'interrupted');
  hosts.sweepLeases();
  assert.deepEqual(gpuHolders(a.box.id), []);
});

test('holding one resource and asking for another that is taken is refused (no hold-and-wait)', () => {
  const a = project('holder');
  const b = project('other', a.box);
  const box2 = hosts.createHost({ name: `gpubox2-${a.p.id}`, ssh_target: 'user@192.0.2.8', purpose: '', notes: '', exclusive: 0 });
  hosts.setHostResources(box2.id, [{ name: 'gpu', slots: 1 }]);
  hosts.attachHost(a.p.id, box2.id);
  hosts.attachHost(b.p.id, box2.id);
  hosts.claimHost(a.builder.id, a.box.name, 'Render', false, { resource: 'gpu' });
  hosts.claimHost(b.builder.id, box2.name, 'Train', false, { resource: 'gpu' });
  // Each asks for the other's GPU: the classic deadlock. Both are refused, with the reason.
  const ra = hosts.claimHost(a.builder.id, box2.name, 'More', false, { resource: 'gpu' });
  const rb = hosts.claimHost(b.builder.id, a.box.name, 'More', false, { resource: 'gpu' });
  for (const r of [ra, rb]) assert.ok('error' in r && /would wait while holding it/.test(r.error) && /release_host/.test(r.error), JSON.stringify(r));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM resource_queue WHERE agent_id IN (?, ?)', a.builder.id, b.builder.id)?.n, 0);
  // Unknown resource: refused with the host's list.
  const bad = hosts.claimHost(a.builder.id, a.box.name, 'x', false, { resource: 'tpu' });
  assert.ok('error' in bad && /heavy, gpu/.test(bad.error));
  hosts.releaseAgentClaims(a.builder.id);
  hosts.releaseAgentClaims(b.builder.id);
});

test('a queued agent has work in hand (the watchdog counts it busy)', () => {
  const a = project('busy1');
  const b = project('busy2', a.box);
  hosts.claimHost(a.builder.id, a.box.name, 'Render', false, { resource: 'gpu' });
  hosts.claimHost(b.builder.id, a.box.name, 'Render', false, { resource: 'gpu' });
  status(b.builder.id, 'idle');
  assert.equal(workInHand(agent(b.builder.id)), `Waiting for ${a.box.name} GPU (1st)`);
  hosts.releaseAgentClaims(a.builder.id);
  hosts.releaseAgentClaims(b.builder.id);
});

test('resources: parsing, and a GPU in use with no lease is flagged', () => {
  assert.deepEqual(hosts.parseResources('gpu, camera:2'), { list: [{ name: 'gpu', slots: 1 }, { name: 'camera', slots: 2 }] });
  assert.ok('error' in hosts.parseResources('gpu:0'));
  const stats = parseUnixStats('@gpu\n35, 2048, 24576\n@gpuapps\n4242, /usr/bin/python3, 6200\n');
  assert.deepEqual(stats.gpu_procs, [{ pid: 4242, name: 'python3', mem: 6200 }]);
  const a = project('flag');
  assert.equal(hosts.gpuAlert(a.box, stats, []), 'python3 (6.1 GB)');
  const win = (out: string) => parseUnixStats(`@gpu\n${out}`);
  assert.equal(hosts.gpuAlert(a.box, win('10, 1500, 8192\n@gpuapps\n1, C:\\Windows\\System32\\dwm.exe, 300\n2, C:\\Windows\\explorer.exe, N/A\n3, C:\\Program Files\\Chrome\\chrome.exe, 400\n'), []), null, 'Windows desktop baseline');
  assert.equal(hosts.gpuAlert(a.box, win('90, 7000, 8192\n@gpuapps\n1, dwm.exe, 300\n4, C:\\Games\\game.exe, 6144\n'), []), 'game.exe (6.0 GB)');
  assert.equal(hosts.gpuAlert(a.box, win('80, 3000, 8192\n@gpuapps\n1, dwm.exe, N/A\n5, C:\\x\\render.exe, N/A\n'), []), 'render.exe', 'unknown memory, busy GPU');
  assert.equal(hosts.gpuAlert(a.box, win('10, 3000, 8192\n@gpuapps\n5, render.exe, N/A\n'), []), null, 'unknown memory, idle GPU');
  hosts.claimHost(a.builder.id, a.box.name, 'Render', false, { resource: 'gpu' });
  const claims = hosts.allHostViews().find((h) => h.id === a.box.id)!.claims;
  assert.equal(hosts.gpuAlert(a.box, stats, claims), null, 'not while someone holds the GPU');
  hosts.releaseAgentClaims(a.builder.id);
});
