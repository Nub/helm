import { SCRATCH } from './testenv.ts';
// Supervised host jobs (hostsupervise.ts) on a local stand-in host: an `ssh` on PATH that runs the remote command here.
// A job survives a killed follower; silence is a stall (tree killed, lease ended, note sent, banner until the agent
// acts); a long job with signs of life (output, heartbeat, CPU) is never stopped; the ceiling warns, can be extended
// and is enforced; HELM_RETRY runs a stopped job once more; the Windows scripts' shape.
// `node --test server/hostsupervise.test.ts`.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const cmd = await import('./commands.ts');
const jobs = await import('./hostjobs.ts');
const sup = await import('./hostsupervise.ts');

const MIN = 60_000;
const USER = { author: 'user' as const, name: 'You' };
db.freezeClock();
const notes: { to: string; text: string }[] = [];
jobs.onJobNote((to, text) => void notes.push({ to, text }));

// The stand-in host: `ssh … -- target <command>` runs <command> here, unless the test drops or hangs the connection.
const FAKE = join(SCRATCH, 'fake-ssh');
const ROOT = join(SCRATCH, 'jobs-root');
mkdirSync(FAKE, { recursive: true });
mkdirSync(ROOT, { recursive: true });
writeFileSync(
  join(FAKE, 'ssh'),
  `#!/usr/bin/env bash
[ -e "${FAKE}/down" ] && { echo "ssh: connect to host fakebox: Connection timed out" >&2; exit 255; }
[ -e "${FAKE}/hang" ] && exec sleep 30
while [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done
shift
exec bash -c "$*"
`,
);
chmodSync(join(FAKE, 'ssh'), 0o755);
process.env.PATH = `${FAKE}:${process.env.PATH}`;
sup.setUnixJobRoot(ROOT);
// A failed test leaves no job behind.
after(() => {
  sup.stopSupervising();
  execSync(`pkill -f '[${ROOT[0]}]${ROOT.slice(1)}' || true`);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jobRow = (id: string) => db.get('SELECT * FROM host_jobs WHERE id = ?', id)!;
/** Rounds until the job's state is `state` (real time: the processes are real). */
async function until(id: string, ok: () => boolean, tries = 40) {
  for (let i = 0; i < tries && !ok(); i++) {
    await sleep(250);
    await sup.superviseTick();
  }
  assert.ok(ok(), `job ${id}: ${JSON.stringify(jobRow(id))}`);
}
const SLEEP_N = 6000 + (process.pid % 3000);
const alive = (tag: string) => {
  try {
    return execSync(`pgrep -f '[${tag[0]}]${tag.slice(1)}'`, { encoding: 'utf8' }).trim().length > 0;
  } catch {
    return false;
  }
};

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'sup', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder', 'Run jobs.');
  const t = tasks.createTask(id, { title: 'Profile it', state: 'active', origin: 'director', description: 'Profile.', driver_agent_id: builder.id } as any, USER);
  db.run("UPDATE agents SET task_id = ?, status = 'working' WHERE id = ?", t.id, builder.id);
  const box = hosts.createHost({ name: `fakebox${id.slice(-4)}`, ssh_target: `user@fakebox${id.slice(-4)}`, purpose: 'profiles', notes: '', exclusive: 0 });
  hosts.attachHost(id, box.id);
  return { project, builder, t, box };
}
const agent = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
/** The builder runs `remote` on the box in the background: Helm takes it. Returns the job's id. */
function start(s: ReturnType<typeof setup>, remote: string, vars = '', description = 'Profile') {
  const command = `${vars}ssh ${s.box.name} '${remote}'`;
  const why = jobs.jobGate(agent(s.builder.id), { command, description, run_in_background: true }, db.newId('tu'), SCRATCH);
  assert.match(why ?? '', /Helm runs this for you on fakebox.*supervised/, why ?? '');
  return String(db.get('SELECT id FROM running_commands WHERE agent_id = ? AND helm_run = 1 ORDER BY started_at DESC, rowid DESC LIMIT 1', s.builder.id)!.id);
}
const noteFor = (s: ReturnType<typeof setup>) => notes.filter((n) => n.to === s.builder.id).map((n) => n.text).join('\n');

test('a normal job: detached on the host, outlives a killed follower and a dropped connection, ends with its output', async () => {
  const s = setup();
  const id = start(s, 'for i in 1 2 3 4; do echo step $i; sleep 1; done; echo all done');
  await until(id, () => jobRow(id).state === 'running');
  // The follower's round hangs and is killed, then the host drops off for a round: the job never depended on either.
  writeFileSync(join(FAKE, 'hang'), '');
  const tick = sup.superviseTick();
  await sleep(300);
  assert.ok(sup.roundOf(id), 'a round is in flight');
  sup.roundOf(id)!.kill('SIGKILL');
  await tick;
  rmSync(join(FAKE, 'hang'));
  writeFileSync(join(FAKE, 'down'), '');
  await sup.superviseTick();
  assert.ok(jobRow(id).fail_since != null, 'the failed round is noted');
  rmSync(join(FAKE, 'down'));
  await until(id, () => jobRow(id).state === 'ended');
  assert.equal(jobRow(id).reason, 'exit');
  assert.match(noteFor(s), /ended with exit code 0[\s\S]*step 4\nall done/);
  assert.equal(db.get('SELECT stopped FROM running_commands WHERE id = ?', id)!.stopped, null);
  assert.ok(!existsSync(join(ROOT, id)) || (await sleep(500), !existsSync(join(ROOT, id))), 'its folder is removed');
});

test('silence is a stall: tree killed on the host, lease ended, the agent told, banner until it acts', async () => {
  const s = setup();
  const id = start(s, `echo started; sleep ${SLEEP_N}`, 'HELM_RESOURCE=heavy ');
  assert.equal(db.all("SELECT 1 FROM host_claims WHERE agent_id = ? AND resource = 'heavy'", s.builder.id).length, 1, 'Helm took the slot for it');
  await until(id, () => jobRow(id).state === 'running' && Number(jobRow(id).offset) > 0);
  assert.ok(alive(`sleep ${SLEEP_N}`));
  db.advanceClock(4 * MIN);
  await sup.superviseTick();
  assert.equal(jobRow(id).state, 'running', 'four minutes of silence is not yet a stall');
  db.advanceClock(2 * MIN);
  await sup.superviseTick();
  assert.equal(jobRow(id).state, 'ended');
  assert.equal(jobRow(id).reason, 'stall');
  assert.ok(!alive(`sleep ${SLEEP_N}`), 'its whole tree is gone: ' + execSync(`ps -eo pid,ppid,sid,stat,args | grep "sleep ${SLEEP_N}" | grep -v grep || true`, { encoding: 'utf8' }));
  assert.equal(db.all('SELECT 1 FROM host_claims WHERE agent_id = ? AND resource IS NOT NULL', s.builder.id).length, 0, 'the lease ended');
  const note = noteFor(s);
  assert.match(note, new RegExp(`stalled: no output, heartbeat, CPU or GPU use for 6 min[\\s\\S]*started[\\s\\S]*Process tree:[\\s\\S]*sleep ${SLEEP_N}`));
  const [shown] = cmd.runningCommands(s.t.id);
  assert.equal(shown?.stopped, 'stalled — stopped after 6 min of silence');
  assert.ok(cmd.runningJobs(s.project.id).some((j) => j.id === id), 'Home and Hosts show it too');
  // The agent acts: the banner goes.
  cmd.commandStarted(agent(s.builder.id), agent(s.builder.id), 'next1', { command: 'ls' });
  assert.equal(cmd.runningCommands(s.t.id).filter((r) => r.id === id).length, 0);
});

test('a long job with signs of life is never stopped: output, heartbeat or CPU, far past its estimate', async () => {
  const s = setup();
  const loud = start(s, 'while true; do echo tick; sleep 0.3; done', 'HELM_ESTIMATE_MIN=1 ', 'Loud');
  const beat = start(s, 'while true; do touch "$HELM_HEARTBEAT"; sleep 0.3; done', 'HELM_ESTIMATE_MIN=1 ', 'Heartbeat');
  const busy = start(s, 'echo go; while true; do :; done', 'HELM_ESTIMATE_MIN=1 ', 'Busy');
  for (const id of [loud, beat, busy]) await until(id, () => jobRow(id).state === 'running');
  // Twenty minutes, a minute a round: four times the silence window, twenty times the estimate.
  for (let i = 0; i < 20; i++) {
    db.advanceClock(MIN);
    await sleep(1100);
    await sup.superviseTick();
  }
  for (const id of [loud, beat, busy]) assert.equal(jobRow(id).state, 'running', `${id} still runs`);
  assert.ok(!noteFor(s), 'nothing to tell');
  hosts.releaseAgentClaims(s.builder.id);
  await sleep(4000);
  for (const id of [loud, beat, busy]) assert.ok(!alive(id) && jobRow(id).reason === 'cancel', `${id} stopped with its agent`);
});

test('the ceiling: a warning with the command that extends it, then the stop', async () => {
  const s = setup();
  const id = start(s, 'while true; do echo tick; sleep 0.5; done', 'HELM_MAX_MIN=10 ', 'Endless');
  await until(id, () => jobRow(id).state === 'running');
  db.advanceClock(9.5 * MIN);
  await sleep(600);
  await sup.superviseTick();
  assert.match(noteFor(s), /nears its ceiling[\s\S]*stops it at 10 min[\s\S]*echo 20 > /);
  // The agent extends it to 30 min (what the note's command does).
  writeFileSync(join(ROOT, id, 'max_min'), '30\n');
  db.advanceClock(2 * MIN);
  await sleep(600);
  await sup.superviseTick();
  assert.equal(jobRow(id).state, 'running', 'extended');
  assert.equal(Number(jobRow(id).ceiling_ms), 30 * MIN);
  db.advanceClock(19 * MIN);
  await sleep(600);
  await sup.superviseTick();
  assert.equal(jobRow(id).reason, 'ceiling');
  assert.match(noteFor(s), /reached its ceiling of 30 min/);
  assert.equal(cmd.runningCommands(s.t.id)[0]?.stopped, 'stopped at its 30 min ceiling');
});

test('HELM_RETRY=1: a stalled job runs once more before the agent is told', async () => {
  const s = setup();
  const id = start(s, 'echo try; sleep 6029', 'HELM_RETRY=1 ', 'Flaky');
  await until(id, () => jobRow(id).state === 'running' && Number(jobRow(id).offset) > 0);
  db.advanceClock(6 * MIN);
  await sup.superviseTick();
  await until(id, () => jobRow(id).state === 'running' && Number(jobRow(id).retried) === 1);
  assert.ok(!noteFor(s), 'not told yet');
  await until(id, () => Number(jobRow(id).offset) > 0);
  db.advanceClock(6 * MIN);
  await sup.superviseTick();
  assert.equal(jobRow(id).state, 'ended');
  assert.match(noteFor(s), /stalled[\s\S]*stopped once and run again/);
  assert.ok(!alive('sleep 6029'));
});

test('Windows: detached through Win32_Process.Create, the tree stopped with taskkill /T /F', () => {
  const start = sup.psStart('job_x', '', 'powershell -c "Get-Date" | findstr 20');
  assert.match(start, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.match(start, /\.helm-jobs\\job_x/);
  const runner = Buffer.from(/FromBase64String\('([^']+)'\)\)\)$/m.exec(start)![1], 'base64').toString('utf8');
  assert.match(runner, /\$env:HELM_HEARTBEAT/);
  assert.match(runner, /cmd\.exe -ArgumentList \('\/d \/s \/c ""' \+ \$D \+ '\\job\.cmd" > "' \+ \$D \+ '\\log" 2>&1"'\)/);
  assert.match(sup.psStop('job_x', 0), /taskkill\.exe \/T \/F \/PID \$P/);
  const probe = sup.psProbe('job_x', 100);
  assert.match(probe, /Seek\(100, 'Begin'\)/);
  assert.match(probe, /nvidia-smi --query-compute-apps=pid/);
  const ans = sup.parseRound('@pids 12 13\r\n@cpu 1500\r\n@exit \r\n@size 10\r\n@beat \r\n@max \r\n@data aGk=\r\n');
  assert.deepEqual([ans.get('pids'), ans.get('cpu'), ans.get('exit'), ans.get('data')], ['12 13', '1500', '', 'aGk=']);
});
