import { SCRATCH } from './testenv.ts';
// Commands and heavy jobs (commands.ts, hosts.ts): durations remembered, a known long command must start in the
// background under a heavy claim, one heavy job per host, the lease kept across commands, a queued job granted the
// slot when it frees, and the two telemetry figures. `node --test server/commands.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const cmd = await import('./commands.ts');
const { addEvent } = await import('./store.ts');
const jobs = await import('./hostjobs.ts');
const jobNotes: { to: string; text: string }[] = [];
jobs.onJobNote((to, text) => void jobNotes.push({ to, text }));
// Parked commands are run by a stand-in: each launch waits for the test to end it.
const launched: { command: string; cwd: string; done: (code: number) => void }[] = [];
jobs.setLaunch((j) => {
  launched.push({ command: j.command, cwd: j.cwd, done: (code) => jobs.jobEnded(j.id, { reason: 'exit', code, minutes: 0, findings: '', retried: 0, filtered: null }) });
  require('node:fs').writeFileSync(j.outFile, 'line 1\nHELM-PROGRESS 2/4 part two\nall passed\n');
});
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const USER = { author: 'user' as const, name: 'You' };
const MIN = 60_000;
db.freezeClock();

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'cmd', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder', 'Hold the queue.');
  const t = tasks.createTask(id, { title: 'Build it', state: 'active', origin: 'director', description: 'Build.', driver_agent_id: builder.id } as any, USER);
  const local = hosts.localHost();
  hosts.attachHost(id, local.id);
  const box = hosts.createHost({ name: `box-${id}`, ssh_target: 'user@192.0.2.1', purpose: 'renders', notes: '', exclusive: 0 });
  hosts.attachHost(id, box.id);
  return { project, builder, t, local, box };
}
const agent = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;

test('durations are remembered; a known long command must start in the background under a heavy claim, which outlives it', () => {
  const { builder, t, local } = setup();
  const build = { command: 'cd /srv/app && make build', description: 'Build' };
  assert.equal(cmd.bashCheck(agent(builder.id), build), null, 'unknown: let through');
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'c1', build);
  assert.equal(cmd.runningCommands(t.id).length, 1);
  db.advanceClock(2 * MIN);
  assert.ok(cmd.commandEnded('c1', 'result'));
  assert.equal(cmd.lastDuration(builder.project_id, 'make   build'), 2 * MIN, 'same command without the cd');
  assert.equal(cmd.runningCommands(t.id).length, 0);
  // Known long now.
  assert.match(cmd.bashCheck(agent(builder.id), build)!, /run_in_background: true/);
  assert.equal(cmd.bashCheck(agent(builder.id), { ...build, run_in_background: true }), null, 'the claim is Helm\'s to take (hostjobs.ts)');
  assert.ok('ok' in hosts.claimHost(builder.id, local.name, 'Building', true));
  assert.equal(cmd.bashCheck(agent(builder.id), { ...build, run_in_background: true }), null);
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'c2', { ...build, run_in_background: true });
  assert.equal(cmd.runningCommands(t.id)[0].host_name, local.name);
  assert.equal(cmd.commandEnded('c2', 'result'), false, 'a background command does not end with its launch result');
  db.advanceClock(2 * MIN);
  assert.ok(cmd.commandEnded('c2', 'notification'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM host_claims WHERE agent_id = ?', builder.id)?.n, 1, 'the lease covers the next command too');
  assert.equal(cmd.bashCheck(agent(builder.id), { ...build, run_in_background: true }), null);
  hosts.releaseHost(builder.id, local.name);
  assert.equal(cmd.bashCheck(agent(builder.id), { command: 'ls' }), null);
});

test('one heavy job per host: a second queues and is granted the slot when it frees; host-free time is kept', () => {
  const a = setup();
  const told: string[] = [];
  hosts.onHostNote((id, text) => /Your turn/.test(text) && told.push(id));
  // Another project's builder shares this machine.
  const b = setup();
  assert.ok('ok' in hosts.claimHost(a.builder.id, a.local.name, 'Suite', true));
  const queued = hosts.claimHost(b.builder.id, b.local.name, 'Build', true);
  assert.ok('ok' in queued && queued.queued && /1st in line/.test(queued.ok), JSON.stringify(queued));
  // b's other host is unreachable in this test, so nothing is free: it queues, and its own box sat free meanwhile.
  db.advanceClock(5 * MIN);
  hosts.releaseHost(a.builder.id, a.local.name);
  assert.deepEqual(told, [b.builder.id], 'granted and told');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM host_claims WHERE agent_id = ? AND host_id = ? AND heavy = 1', b.builder.id, b.local.id)?.n, 1);
  assert.equal(cmd.hostFreeWaitMs(b.t.id), 5 * MIN, 'box was free for the five minutes it queued');
  // Two heavy jobs at once on two hosts.
  assert.ok('ok' in hosts.claimHost(b.builder.id, b.box.name, 'Render', true));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM host_claims WHERE agent_id = ? AND heavy = 1', b.builder.id)?.n, 2);
  hosts.releaseAgentClaims(b.builder.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM heavy_jobs WHERE agent_id = ? AND ended_at IS NULL', b.builder.id)?.n, 0);
});

test('idle wait: a command running with nothing else in hand counts; light work in the wait does not', () => {
  const { builder, t } = setup();
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'i1', { command: 'make build', run_in_background: true });
  // Two minutes of light work every 10 s, then two minutes of nothing.
  for (let i = 0; i < 12; i++) {
    db.advanceClock(10_000);
    addEvent(agent(builder.id), 'tool', { id: `r${i}`, name: 'Read', summary: 'docs' });
  }
  db.advanceClock(2 * MIN);
  cmd.commandEnded('i1', 'notification');
  assert.equal(cmd.idleWaitMs(t.id), 2 * MIN - 20_000);
});

test('a sleep or wait loop over 30 s is refused in the foreground; short sleeps and backgrounded waits pass', () => {
  const { builder } = setup();
  const check = (command: string, bg = false) => cmd.bashCheck(agent(builder.id), { command, ...(bg ? { run_in_background: true } : {}) });
  const refused = [
    'while [ ! -f out/done ]; do sleep 10; done',
    'until curl -sf localhost:3000/health; do sleep 5; done',
    'for i in $(seq 1 24); do test -f out/done && break; sleep 5; done',
    'for i in {1..40}; do sleep 3; done',
    'sleep 120 && cat build.log',
    'sleep 2m',
    'sleep 45',
    'cd build && sleep 31 && ls',
    "timeout 60 bash -c 'until [ -f out/done ]; do sleep 2; done'",
    "timeout 300 bash -c 'until [ -f out/done ]; do sleep 5; done'",
  ];
  for (const c of refused) assert.match(check(c) ?? '', /Run it in the background and carry on/, c);
  const fine = [
    'sleep 2 && curl -s localhost:3000',
    'for i in 1 2 3; do sleep 2; done',
    'sleep 30 && ls',
    "timeout 30 bash -c 'until [ -f out/done ]; do sleep 2; done'",
    'while read l; do echo "$l"; done < list.txt',
    'timeout 600 npm test',
    'npm run build',
  ];
  for (const c of fine) assert.equal(check(c), null, c);
  assert.equal(check('while [ ! -f out/done ]; do sleep 10; done', true), null, 'in the background it waits for no one');
  assert.equal(cmd.waitSeconds('for i in {1..24}; do sleep 5; done'), 120);
});


const heavyClaims = (agentId: string) => db.all('SELECT * FROM host_claims WHERE agent_id = ? AND resource IS NOT NULL', agentId);

test('a heavy command with no claim: Helm claims for it, binds it, and releases the claim when it ends', () => {
  const { builder, t, local } = setup();
  const build = { command: 'make release', description: 'Release build', run_in_background: true };
  db.run('INSERT INTO command_durations (project_id, key, ms, at) VALUES (?,?,?,?)', builder.project_id, 'make release', 3 * MIN, db.now());
  assert.equal(jobs.jobGate(agent(builder.id), build, 'a1', SCRATCH), null, 'granted: it runs');
  const [claim] = heavyClaims(builder.id);
  assert.ok(claim && claim.auto === 1 && claim.host_id === local.id, 'an auto claim on this machine');
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'a1', build);
  assert.equal(cmd.runningCommands(t.id)[0].host_name, local.name, 'bound to it');
  // A light command meanwhile is not bound.
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'a2', { command: 'ls' });
  assert.equal(db.get('SELECT claim_id FROM running_commands WHERE id = ?', 'a2')?.claim_id, null);
  cmd.commandEnded('a2', 'result');
  db.advanceClock(3 * MIN);
  cmd.commandEnded('a1', 'notification');
  assert.equal(heavyClaims(builder.id).length, 0, 'released when it ended');
  // A claim_host lease is the agent's: kept after the command.
  assert.ok('ok' in hosts.claimHost(builder.id, local.name, 'A series of builds', true));
  assert.equal(jobs.jobGate(agent(builder.id), build, 'a3', SCRATCH), null);
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'a3', build);
  cmd.commandEnded('a3', 'notification');
  assert.equal(heavyClaims(builder.id).length, 1, 'the explicit lease stays');
  hosts.releaseAgentClaims(builder.id);
});

test('queued: the command is parked, Helm runs it on grant with no agent turn, then wakes the agent and frees the slot', () => {
  const a = setup();
  const b = setup();
  const told: string[] = [];
  hosts.onHostNote((id, text) => void told.push(`${id}: ${text}`));
  const suite = { command: "HELM_RESOURCE=heavy HELM_ESTIMATE_MIN=2 bash -c 'npm run suite'", description: 'Integration suite', run_in_background: true };
  // A holds this machine's heavy slot through its own command.
  assert.equal(jobs.jobGate(agent(a.builder.id), { command: 'HELM_RESOURCE=heavy HELM_ESTIMATE_MIN=5 ./render.sh', description: 'Render', run_in_background: true }, 'q1', SCRATCH), null);
  cmd.commandStarted(agent(a.builder.id), agent(a.builder.id), 'q1', { command: 'HELM_RESOURCE=heavy HELM_ESTIMATE_MIN=5 ./render.sh', description: 'Render', run_in_background: true });
  // B's command needs it too: parked.
  const parked = jobs.jobGate(agent(b.builder.id), suite, 'q2', '/srv/b');
  assert.match(parked ?? '', /Parked, not refused: .*1st in line behind "Builder" of cmd, about 5 min to wait/, parked ?? '');
  cmd.commandStarted(agent(b.builder.id), agent(b.builder.id), 'q2', suite);
  assert.equal(cmd.runningCommands(b.t.id).length, 0, 'a parked call is not a running command');
  const [q] = hosts.taskQueue(b.t.id);
  assert.equal(q.place, 1);
  assert.equal(q.wait_ms, 5 * MIN);
  assert.equal(q.behind.task_title, 'Build it');
  assert.equal(q.activity, 'Integration suite');
  // A's command ends: its auto claim goes, the slot goes to B, and Helm starts B's command itself.
  db.advanceClock(5 * MIN);
  cmd.commandEnded('q1', 'notification');
  assert.equal(heavyClaims(a.builder.id).length, 0);
  assert.equal(launched.length, 1, 'Helm launched it');
  assert.equal(launched[0].cwd, '/srv/b');
  assert.equal(told.filter((x) => x.startsWith(b.builder.id)).length, 0, 'no "your turn" note: nothing for the agent to do');
  const [running] = cmd.runningCommands(b.t.id);
  assert.ok(running && running.helm_run === 1 && running.host_name === b.local.name && running.expected_ms === 2 * MIN);
  cmd.pollProgress();
  assert.deepEqual([cmd.runningCommands(b.t.id)[0].progress_n, cmd.runningCommands(b.t.id)[0].progress_total, cmd.runningCommands(b.t.id)[0].step], [2, 4, 'part two']);
  // A session closing does not stop what Helm runs.
  cmd.endCommandsOf(b.builder.id);
  assert.equal(cmd.runningCommands(b.t.id).length, 1);
  db.advanceClock(2 * MIN);
  launched.pop()!.done(0);
  const note = jobNotes.find((n) => n.to === b.builder.id);
  assert.match(note?.text ?? '', /ended with exit code 0 after 2 min: Integration suite[\s\S]*all passed[\s\S]*Full output:/);
  assert.equal(heavyClaims(b.builder.id).length, 0, 'the slot is free again');
  assert.equal(cmd.lastDuration(b.builder.project_id, suite.command), 2 * MIN, 'its duration is learned');
});

test('no hold-and-wait: an agent holding a lease whose command needs another that is taken is refused', () => {
  const a = setup();
  const b = setup();
  hosts.setHostResources(a.box.id, [{ name: 'gpu', slots: 1 }]);
  // b's builder holds this machine's heavy slot; a's holds the box's GPU.
  assert.ok('ok' in hosts.claimHost(b.builder.id, b.local.name, 'Suite', true));
  assert.ok('ok' in hosts.claimHost(a.builder.id, a.box.name, 'Render', false, { resource: 'gpu' }));
  const why = jobs.jobGate(agent(a.builder.id), { command: `HELM_HOST=${a.local.name} HELM_RESOURCE=heavy make`, run_in_background: true }, 'd1', SCRATCH);
  assert.match(why ?? '', /two holders waiting on each other/);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM parked_commands WHERE agent_id = ?", a.builder.id)?.n, 0, 'nothing parked');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM resource_queue WHERE agent_id = ?', a.builder.id)?.n, 0, 'not queued');
  hosts.releaseAgentClaims(a.builder.id);
  hosts.releaseAgentClaims(b.builder.id);
});

test('estimates and progress: a named estimate, else the median of the last runs; HELM-PROGRESS lines', () => {
  const { builder, t } = setup();
  for (const [i, m] of [4, 10, 5].entries()) {
    cmd.commandStarted(agent(builder.id), agent(builder.id), `e${i}`, { command: 'make docs' });
    db.advanceClock(m * MIN);
    cmd.commandEnded(`e${i}`, 'result');
  }
  assert.equal(cmd.estimateMs(builder.project_id, 'make docs'), 5 * MIN, 'median of 4, 10, 5');
  assert.equal(cmd.lastDuration(builder.project_id, 'make docs'), 5 * MIN);
  assert.equal(cmd.estimateMs(builder.project_id, 'HELM_ESTIMATE_MIN=20 make docs'), 20 * MIN, 'named');
  assert.equal(cmd.commandKey('HELM_RESOURCE=gpu HELM_ESTIMATE_MIN=20 make docs'), 'make docs');
  assert.deepEqual(cmd.jobSpec("HELM_HOST=buildbox HELM_RESOURCE=GPU ./render"), { resource: 'gpu', host: 'buildbox', estimateMs: null, maxMs: null, retry: false, none: false });
  assert.deepEqual(cmd.jobSpec('HELM_RESOURCE=none ./x'), { resource: null, host: null, estimateMs: null, maxMs: null, retry: false, none: true });
  assert.equal(cmd.jobSpec('ssh -p 2222 build@box.lan make').host, 'build@box.lan');
  assert.deepEqual(cmd.parseProgress('x\nHELM-PROGRESS 1/3 forest\nnoise\nHELM-PROGRESS 2/3 cave level\n'), { n: 2, total: 3, step: 'cave level' });
  assert.equal(cmd.parseProgress('no progress here'), null);
  assert.deepEqual(cmd.parseProgress('HELM-PROGRESS 9/4'), { n: 4, total: 4, step: '' });
  // A background command's launch result names its output file: progress is read from it.
  const file = require('node:path').join(SCRATCH, 'bg.output');
  require('node:fs').writeFileSync(file, 'HELM-PROGRESS 3/8 tundra\n');
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'p1', { command: 'make all', run_in_background: true });
  cmd.commandEnded('p1', 'result', `Command running in background with ID: b1. Output is being written to: ${file}. You will be notified.`);
  cmd.pollProgress();
  const r = cmd.runningCommands(t.id).find((c) => c.id === 'p1');
  assert.deepEqual([r?.progress_n, r?.progress_total, r?.step], [3, 8, 'tundra']);
  // A refused call learns nothing.
  cmd.commandStarted(agent(builder.id), agent(builder.id), 'p2', { command: 'make docs' });
  cmd.commandRefused('p2');
  cmd.commandEnded('p2', 'result');
  assert.equal(cmd.lastDuration(builder.project_id, 'make docs'), 5 * MIN);
});
