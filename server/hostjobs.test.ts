import { SCRATCH } from './testenv.ts';
// Host jobs routed through the supervisor (hostjobs.ts): which ssh commands Helm takes (long ones to a known host),
// which it leaves alone (short ones, unknown hosts, shapes the local shell would change), and what the supervisor is
// given: the remote part, the local filter, the estimate, ceiling and retry. `node --test server/hostjobs.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const cmd = await import('./commands.ts');
const jobs = await import('./hostjobs.ts');
type StartJob = import('./hostsupervise.ts').StartJob;

const USER = { author: 'user' as const, name: 'You' };
db.freezeClock();
const launched: StartJob[] = [];
jobs.setLaunch((j) => void launched.push(j));
const notes: { to: string; text: string }[] = [];
jobs.onJobNote((to, text) => void notes.push({ to, text }));

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'jobs', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const builder = runtime.createAgent(project, runtime.rootAgent(project), s.roles.find((r) => r.id === 'builder')!, 'Builder', 'Run.');
  const t = tasks.createTask(id, { title: 'Bench', state: 'active', origin: 'director', description: 'Bench.', driver_agent_id: builder.id } as any, USER);
  db.run("UPDATE agents SET task_id = ? WHERE id = ?", t.id, builder.id);
  hosts.attachHost(id, hosts.localHost().id);
  const box = hosts.createHost({ name: `zbox${id.slice(-4)}`, ssh_target: `me@zbox${id.slice(-4)}.local`, purpose: 'bench', notes: '', exclusive: 0 });
  hosts.attachHost(id, box.id);
  return { project, builder: db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, t, box };
}

test('parseSsh: the remote words as ssh sends them, the local filter, and the shapes it leaves alone', () => {
  assert.deepEqual(jobs.parseSsh(`ssh zgamer.local "powershell -c Get-Date" | grep 20`), { target: 'zgamer.local', remote: 'powershell -c Get-Date', filter: 'grep 20' });
  assert.deepEqual(jobs.parseSsh(`HELM_ESTIMATE_MIN=30 cd /x && ssh -o ConnectTimeout=5 -p 22 me@box 'cd ~/w && nix develop -c cargo bench' 2>&1 | tail -40`), { target: 'me@box', remote: 'cd ~/w && nix develop -c cargo bench', filter: 'tail -40' });
  assert.deepEqual(jobs.parseSsh(`ssh -t box make -j8 all`), { target: 'box', remote: 'make -j8 all', filter: null });
  for (const c of [`ssh box "echo $HOME"`, 'ssh box `hostname`', 'ssh box make > out.txt', 'ssh box make && echo ok', 'ssh box', 'timeout 60 ssh box make', 'scp a box:b', `ssh box 'unterminated`, 'ssh box ls ~/x']) assert.equal(jobs.parseSsh(c), null, c);
});

test('a long ssh to a known host is Helm\'s, supervised; short, unknown and local ones run as written', () => {
  const s = setup();
  const target = s.box.ssh_target.split('@')[1];
  launched.length = 0;
  // Foreground with no history: short, unchanged.
  assert.equal(jobs.jobGate(s.builder, { command: `ssh ${target} uptime` }, 'r1', SCRATCH), null);
  // Unknown host, or a shape the local shell would change: unchanged.
  assert.equal(jobs.jobGate(s.builder, { command: `ssh elsewhere.local 'make bench'`, run_in_background: true }, 'r2', SCRATCH), null);
  assert.equal(jobs.jobGate(s.builder, { command: `ssh ${target} "make $TARGET"`, run_in_background: true }, 'r3', SCRATCH), null);
  assert.equal(launched.length, 0);
  // In the background to a known host: Helm runs it, detached there, and answers the call.
  const why = jobs.jobGate(s.builder, { command: `HELM_ESTIMATE_MIN=40 HELM_RETRY=1 ssh ${target} "powershell -File bench.ps1" | findstr fps`, description: 'GPU bench', run_in_background: true }, 'r4', SCRATCH);
  assert.match(why ?? '', /^Helm runs this for you on zbox\w+, supervised: detached there, stopped only after 10 min with no sign of life or at 240 min\. Do not run it again/);
  const [j] = launched;
  assert.equal(j.host.id, s.box.id);
  assert.equal(j.command, 'powershell -File bench.ps1');
  assert.equal(j.filter, 'findstr fps');
  assert.equal(j.cwd, '');
  assert.deepEqual([j.estimateMs, j.maxMs, j.retry, j.watchSilence], [40 * 60_000, null, true, true]);
  const [row] = cmd.runningCommands(s.t.id);
  assert.ok(row && row.helm_run === 1 && row.host_name === s.box.name && row.label === 'GPU bench');
  assert.equal(cmd.runningCommands(s.t.id).filter((r) => r.id === 'r4').length, 0, 'the refused call is not a run');
});

test('a command Helm runs here that reaches another machine itself has no silence watch; HELM_MAX_MIN is the ceiling', () => {
  const s = setup();
  launched.length = 0;
  // Queued behind another agent's heavy job, then granted: parked, then run here (its ssh is not one Helm can take apart).
  const other = setup();
  hosts.claimHost(other.builder.id, hosts.localHost().id, 'Other', true, { auto: false });
  const why = jobs.jobGate(s.builder, { command: `HELM_RESOURCE=heavy HELM_MAX_MIN=600 bash -c 'ssh somewhere make'`, run_in_background: true }, 'p1', '/srv/x');
  assert.match(why ?? '', /^Parked, not refused/);
  hosts.releaseHost(other.builder.id);
  const j = launched.at(-1)!;
  assert.equal(j.host.is_local, 1);
  assert.equal(j.cwd, '/srv/x');
  assert.deepEqual([j.maxMs, j.watchSilence], [600 * 60_000, false]);
});

test('a stopped job: its banner line, its lease ended, the agent woken; acting clears the banner', () => {
  const s = setup();
  launched.length = 0;
  const target = s.box.ssh_target.split('@')[1];
  jobs.jobGate(s.builder, { command: `HELM_RESOURCE=heavy ssh ${target} 'sleep 9999'`, run_in_background: true }, 'x1', SCRATCH);
  const j = launched.at(-1)!;
  assert.equal(db.all('SELECT 1 FROM host_claims WHERE agent_id = ? AND resource IS NOT NULL', s.builder.id).length, 1);
  jobs.jobEnded(j.id, { reason: 'stall', code: null, minutes: 7, findings: 'Process tree:\n 1 0 S sleep 9999', retried: 0, filtered: null });
  assert.equal(db.all('SELECT 1 FROM host_claims WHERE agent_id = ? AND resource IS NOT NULL', s.builder.id).length, 0, 'lease ended');
  assert.equal(cmd.runningCommands(s.t.id)[0]?.stopped, 'stalled — stopped after 7 min of silence');
  assert.match(notes.at(-1)!.text, /stalled: no output, heartbeat, CPU or GPU use for 7 min[\s\S]*sleep 9999/);
  cmd.commandStarted(s.builder, s.builder, 'x2', { command: 'cat log' });
  assert.equal(cmd.runningCommands(s.t.id).filter((r) => r.id === j.id).length, 0);
});
