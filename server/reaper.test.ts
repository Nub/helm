import { SCRATCH } from './testenv.ts';
// The reaper and the memory guard (reaper.ts) on real processes here: an orphaned stand-in tree of a closed agent is
// killed, a live agent's is kept; with the cgroup's memory faked, the largest agent command over its share is killed and
// its agent told. Only the stand-ins this test starts are ever listed (reaperIO.list is narrowed to them).
// `node --test server/reaper.test.ts` (Linux: reads /proc).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const reaper = await import('./reaper.ts');
const oom = await import('./oom.ts');

const notes: { to: string; text: string }[] = [];
hosts.onHostNote((to, text) => void notes.push({ to, text }));

function builder(name: string) {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const p = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const b = runtime.createAgent(p, runtime.rootAgent(p), s.roles.find((r) => r.id === 'builder')!, `Builder ${name}`, 'Test.');
  const t = tasks.createTask(id, { title: `Test ${name}`, state: 'active', origin: 'director', description: 'Test.', driver_agent_id: b.id } as any, { author: 'user', name: 'You' });
  db.run("UPDATE agents SET task_id = ?, status = 'working' WHERE id = ?", t.id, b.id);
  return db.get('SELECT * FROM agents WHERE id = ?', b.id)!;
}

// Every stand-in pid this test started: the only processes the reaper sees, and all killed at the end.
const mine = new Set<number>();
after(() => {
  for (const p of mine) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {}
  }
});
const realList = reaper.reaperIO.list;
reaper.reaperIO.list = () => realList().filter((p) => mine.has(p.pid));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number) {
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 10));
  return !alive(pid);
}

/** An agent's orphaned tree: a shell that starts `tail -f /dev/null` under a second one and exits, so both are reparented away from this process. */
function orphanTree(agentId: string): Promise<{ top: number; child: number }> {
  const env = { PATH: process.env.PATH, OWNER_HELM_AGENT: agentId, HELM_AGENT_ID: agentId };
  const sh = spawn('bash', ['-c', `bash -c 'tail -f /dev/null & echo "$$ $!"; wait' &`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise((r) => sh.once('exit', r));
  return new Promise((res) =>
    sh.stdout!.once('data', async (d) => {
      const [top, child] = String(d).trim().split(' ').map(Number);
      mine.add(top);
      mine.add(child);
      await exited;
      (sh.stdout as unknown as { destroy: () => void }).destroy();
      // The outer shell is gone: its child is no longer under this process.
      for (let i = 0; i < 100 && (reaper.readProc(top)?.ppid ?? process.pid) === process.pid; i++) await new Promise((r) => setTimeout(r, 10));
      res({ top, child });
    }),
  );
}

test('an orphaned tree of a closed agent is killed and journalled; a live agent\'s is kept', async () => {
  const closed = builder('closed');
  const live = builder('live');
  const a = await orphanTree(closed.id);
  const b = await orphanTree(live.id);
  assert.notEqual(reaper.readProc(a.top)!.ppid, process.pid, 'the stand-in is reparented');
  db.run("UPDATE agents SET status = 'closed' WHERE id = ?", closed.id);
  db.run("UPDATE agents SET status = 'idle' WHERE id = ?", live.id);

  const reaped = reaper.reapOnce();
  assert.deepEqual(reaped.map((r) => [r.agentId, r.pid, r.count]), [[closed.id, a.top, 2]]);
  assert.ok(await gone(a.child), 'the tail under the closed agent\'s shell is killed');
  assert.ok(await gone(a.top));
  assert.ok(alive(b.top) && alive(b.child), 'the live agent\'s background tree is kept');
  const j = db.all('SELECT * FROM journal WHERE project_id = ?', closed.project_id);
  assert.equal(j.length, 1);
  assert.match(j[0].title, /leftover process of Builder closed: bash -c tail/);
  assert.match(j[0].body, /agent Builder closed is closed.*in 2 processes, running \d+ min/);
  assert.equal(db.all('SELECT * FROM journal WHERE project_id = ?', live.project_id).length, 0);

  // The live agent's task finished: its leftovers go too.
  db.run('UPDATE agents SET per_task = 1 WHERE id = ?', live.id);
  db.run("UPDATE tasks SET state = 'done' WHERE id = ?", live.task_id);
  assert.equal(reaper.reapOnce()[0]?.why, 'its task is done');
  assert.ok(await gone(b.child));
});

test('the memory guard kills the largest agent command over its share after the hold, and tells its agent', async () => {
  const small = builder('small');
  const hog = builder('hog');
  const s = await orphanTree(small.id);
  const h = await orphanTree(hog.id);
  const GB = 1 << 30;
  // Sizes faked: the hog's tail holds 6 GB, the small one's 1 GB; the cap is 12 GB, so the share is 4 GB.
  reaper.reaperIO.list = () => realList().filter((p) => mine.has(p.pid)).map((p) => ({ ...p, mem: p.pid === h.child ? 6 * GB : p.pid === s.child ? GB : p.mem }));
  let t = 1_000_000;
  reaper.reaperIO.now = () => t;
  const mem = { current: 8 * GB, high: 10 * GB, max: 12 * GB, fullAvg10: 0 };
  reaper.reaperIO.mem = () => mem;

  // Below memory.high and no pressure: nothing, however long.
  for (let i = 0; i < 5; i++, t += 10_000) assert.equal(reaper.guardOnce(), null);
  // At memory.high: nothing until it has held for 30 s.
  mem.current = 10 * GB;
  assert.equal(reaper.guardOnce(), null);
  t += 20_000;
  assert.equal(reaper.guardOnce(), null);
  assert.ok(alive(h.child));
  const before = oom.memSnapshot();
  t += 10_000;
  const k = reaper.guardOnce();
  assert.equal(k?.agentId, hog.id);
  assert.equal(k?.pid, h.top);
  assert.ok(await gone(h.child), 'the hog\'s whole command is killed');
  assert.ok(alive(s.child), 'the smaller command is kept');
  assert.equal(notes.filter((n) => n.to === hog.id).length, 1);
  assert.ok(notes.find((n) => n.to === hog.id)!.text.includes(oom.MEMORY_KILL_NOTE));
  // A Bash command that died of it says so in its result, as for a kernel OOM kill.
  assert.equal(oom.memoryKillLine('Exit code 137', before, undefined, () => false), oom.MEMORY_KILL_NOTE);
  assert.match(db.all('SELECT * FROM journal WHERE project_id = ?', hog.project_id)[0].title, /killed Builder hog's command for memory/);

  // Pressure "full" alone triggers too, but the small command is under its share: nothing is killed.
  mem.current = 5 * GB;
  mem.fullAvg10 = 45;
  for (let i = 0; i < 5; i++, t += 10_000) assert.equal(reaper.guardOnce(), null);
  assert.ok(alive(s.child));
});

test('a prompt trial stopped mid-arm leaves nothing its arm started', async () => {
  // A stand-in trial: starts an arm the way prompttrial.ts does (detached, marked, tracked), whose shell starts a stand-in
  // scratch server that leaves the group (setsid), then waits to be stopped.
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const script = join(SCRATCH, 'trial.ts');
  const here = import.meta.dirname;
  writeFileSync(
    script,
    `import ${JSON.stringify(join(here, 'testenv.ts'))};
import { spawn } from 'node:child_process';
import { ARM_VAR, trackArm } from ${JSON.stringify(join(here, 'checks/prompttrial/stop.ts'))};
const marker = 'trial-' + process.pid;
const arm = spawn('bash', ['-c', 'setsid tail -f /dev/null & echo $!; wait'], { env: { PATH: process.env.PATH, [ARM_VAR]: marker }, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
trackArm(marker, arm.pid);
arm.stdout.once('data', (d) => console.log(arm.pid + ' ' + String(d).trim()));
setInterval(() => {}, 1000);
`,
  );
  const trial = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  after(() => void trial.kill('SIGKILL'));
  const [armPid, server] = await new Promise<number[]>((res) => trial.stdout!.once('data', (d) => res(String(d).trim().split(' ').map(Number))));
  mine.add(armPid);
  mine.add(server);
  assert.ok(alive(armPid) && alive(server));
  trial.kill('SIGTERM');
  await new Promise((r) => trial.once('exit', r));
  assert.ok(await gone(server), 'the stand-in scratch server is gone');
  assert.ok(await gone(armPid), 'the arm is gone');
});
