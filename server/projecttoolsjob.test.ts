import { SCRATCH } from './testenv.ts';
// Command tools run by Helm with no agent (projecttoolsjob.ts): the command through a workspace's real clean runner,
// its output files posted as previews by kind (or its last lines as text), a topic with quotes, ; and $(…) reaching the
// command as one argument without running, a failure posted with its error, a run inside a task posting there, and the
// danger check at registration. `node --test server/projecttoolsjob.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const jobs = await import('./hostjobs.ts');
const hw = await import('./hostwork.ts');
const pt = await import('./projecttools.ts');
const { runProjectTool } = await import('./projecttoolsrun.ts');
const tj = await import('./projecttoolsjob.ts');

// No agent is told anything: every note Helm would send an agent about a job is recorded here.
const notes: string[] = [];
jobs.onJobNote((_to, text) => void notes.push(text));

// The workspace: a folder with the real clean runner (hostwork.ts wrapperScript) and the scripts prepare writes.
const workspaces = new Map<number, string>();
tj.setPrepare(async (id) => {
  const r = db.get('SELECT * FROM project_tool_runs WHERE id = ?', id)!;
  const t = pt.getProjectTool(r.tool_id)!;
  const project = db.get('SELECT * FROM projects WHERE id = ?', r.project_id)!;
  const ws = mkdtempSync(join(SCRATCH, 'ws-'));
  for (const d of ['.helm', 'home', 'tmp', join('src', t.folder)]) mkdirSync(join(ws, d), { recursive: true });
  writeFileSync(join(ws, '.helm', 'run'), hw.wrapperScript({ is_local: 1, work_root: SCRATCH, work_env: '', work_caches: '' }, 'p'));
  chmodSync(join(ws, '.helm', 'run'), 0o755);
  writeFileSync(join(ws, '.helm', 'setup.sh'), '');
  writeFileSync(join(ws, '.helm', 'topic'), String(r.topic));
  writeFileSync(join(ws, '.helm', 'tool.cmd'), tj.toolScript(t));
  writeFileSync(join(ws, '.helm', 'tool.sh'), `#!/usr/bin/env bash\nexec "${ws}/.helm/run" < "${ws}/.helm/tool.cmd" 2>&1\n`);
  workspaces.set(id, ws);
  tj.launchRun(id, t, project, hosts.localHost(), `bash ${ws}/.helm/tool.sh`, ws);
});
tj.setFetchResults(async (r) => workspaces.get(Number(r.id)) ?? null);
// The job: run at once, its output in the job's file, and its end reported as the supervisor would.
jobs.setLaunch((j) => {
  const p = spawnSync('bash', ['-c', j.command], { encoding: 'utf8' });
  writeFileSync(j.outFile, `${p.stdout}${p.stderr}`);
  jobs.jobEnded(j.id, { reason: 'exit', code: p.status, minutes: 0, findings: '', retried: 0, filtered: null });
});

function setup() {
  const id = db.newId('pr');
  // Outside Helm's data folder (SCRATCH), which the danger check guards.
  const path = mkdtempSync(join(tmpdir(), `helm-test-${process.pid}-proj-`));
  process.on('exit', () => rmSync(path, { recursive: true, force: true }));
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'tools', path, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  runtime.rootAgent(project);
  return project;
}
const ok = <T>(r: { tool: T } | { error: string }): T => {
  if ('error' in r) throw new Error(r.error);
  return r.tool;
};
async function ran(t: ReturnType<typeof pt.getProjectTool> & {}, topic: string, who = pt.USER_WHO) {
  const r = runProjectTool(t, topic, who);
  if ('error' in r || !('run' in r)) throw new Error(JSON.stringify(r));
  for (let i = 0; i < 200; i++) {
    const run = pt.toolRuns(t.id).find((x) => x.id === r.run)!;
    if (run.status === 'done' || run.status === 'failed') return { run, ws: workspaces.get(r.run)! };
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error('the run never ended');
}
const preview = (id: string) => db.get('SELECT * FROM previews WHERE id = ?', id)!;
const TOOL = { purpose: 'Charts something.', when_to_use: 'When asked.' };

test('a command run posts its output files as previews by kind, with no agent turn and no task', async () => {
  const project = setup();
  const tasksBefore = Number(db.get('SELECT COUNT(*) AS n FROM tasks')!.n);
  const agentsBefore = Number(db.get('SELECT COUNT(*) AS n FROM agents')!.n);
  const t = ok(pt.createProjectTool(project.id, {
    ...TOOL, name: 'Chart it', folder: 'bench',
    command: `echo "HELM-PROGRESS 1/2 work"; printf '{"type":"bar","labels":["a"],"series":[{"name":"ms","values":[3]}]}' > out/chart.json; echo walked`,
    outputs: 'out/chart.json\nmissing.png',
  }, pt.USER_WHO));
  // The folder the command writes into exists in the checkout.
  const cmd = t.command;
  ok(pt.updateProjectTool(t.id, { command: `mkdir -p out; ${cmd}` }, pt.USER_WHO));
  const { run } = await ran(pt.getProjectTool(t.id)!, 'shadows');
  assert.equal(run.status, 'done', run.error);
  assert.equal(run.kind, 'command');
  assert.equal(run.task_id, '');
  const p = preview(run.preview!.id);
  assert.equal(p.kind, 'chart');
  assert.equal(JSON.parse(p.content).series[0].values[0], 3);
  assert.equal(p.task_id, null);
  assert.match(p.caption, new RegExp(`Run of \\[\\[${t.id}\\]\\] on: shadows`));
  assert.deepEqual(notes, [], 'no agent was told anything');
  assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM tasks')!.n), tasksBefore, 'no task was filed');
  assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM agents')!.n), agentsBefore, 'no agent was started');
  assert.match(pt.runLine(run), /^ran, preview \[\[pv_/);

  // No output files: the last lines, as text (progress lines left out).
  const plain = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Say it', command: 'echo one; echo two' }, pt.USER_WHO));
  const r2 = (await ran(plain, '')).run;
  const p2 = preview(r2.preview!.id);
  assert.equal(p2.kind, 'text');
  assert.equal(p2.content, 'one\ntwo');
});

test('a topic with quotes, ; and $(…) reaches the command as one argument and never runs', async () => {
  const project = setup();
  const topic = `it's "x"; touch PWNED1 && $(touch PWNED2) \`touch PWNED3\` | touch PWNED4 '; touch PWNED5; '`;
  const t = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Echo it', command: `printf '[%s]\\n' {topic} > got.txt; printf '%s' "$HELM_TOPIC" > env.txt`, outputs: 'got.txt, env.txt' }, pt.USER_WHO));
  const { run, ws } = await ran(t, topic);
  assert.equal(run.status, 'done', run.error);
  assert.equal(readFileSync(join(ws, 'src', 'got.txt'), 'utf8'), `[${topic}]\n`, 'one argument, exactly the topic');
  assert.equal(readFileSync(join(ws, 'src', 'env.txt'), 'utf8'), topic);
  const everything = spawnSync('find', [ws, SCRATCH, '-name', 'PWNED*'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(everything, '', 'nothing in the topic ran');
  const ids = db.all("SELECT id, kind FROM previews WHERE caption LIKE ? ORDER BY created_at", `%${t.id}%`);
  assert.deepEqual(ids.map((x) => x.kind), ['text', 'text']);
});

test('a failing command shows its error and last output; a run inside a task posts there', async () => {
  const project = setup();
  const task = tasks.createTask(project.id, { title: 'Check frames', state: 'active', origin: 'director', description: 'x' } as any, tasks.USER);
  const t = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Break it', command: 'echo working; echo boom >&2; exit 3' }, pt.USER_WHO));
  const { run } = await ran(t, 'fog', { name: 'Director', agentId: null, threadId: task.id });
  assert.equal(run.status, 'failed');
  assert.match(run.error, /exited with code 3/);
  assert.equal(run.task_id, task.id);
  const p = preview(run.preview!.id);
  assert.equal(p.kind, 'text');
  assert.equal(p.task_id, task.id);
  assert.match(p.title, /Break it: fog failed/);
  assert.match(p.content, /exited with code 3[\s\S]*Last lines:[\s\S]*working[\s\S]*boom/);
  assert.match(pt.runLine(run), /^failed in \[\[task_.*exited with code 3/);
  const msgs = db.all('SELECT body FROM task_messages WHERE task_id = ?', task.id).map((m) => m.body);
  assert.ok(msgs.some((b) => b.startsWith(`Failed: [[${t.id}]] on fog.`) && b.includes(p.id)), JSON.stringify(msgs));
  assert.deepEqual(notes, []);
  // A task of another project is not where its preview goes.
  const other = tasks.createTask(setup().id, { title: 'Elsewhere', state: 'active', origin: 'director', description: 'x' } as any, tasks.USER);
  const r2 = runProjectTool(t, '', { name: 'Director', agentId: null, threadId: other.id });
  assert.ok('run' in r2 && db.get('SELECT task_id FROM project_tool_runs WHERE id = ?', r2.run)!.task_id === '');
});

test('the danger check refuses a command tool at registration and on change; output paths stay inside', () => {
  const project = setup();
  const bad = pt.createProjectTool(project.id, { ...TOOL, name: 'Wipe', command: 'rm -rf ~' }, pt.USER_WHO);
  assert.ok('error' in bad && /danger check/.test(bad.error), JSON.stringify(bad));
  const t = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Fine', command: 'echo hi' }, pt.USER_WHO));
  const ch = pt.updateProjectTool(t.id, { command: `rm -rf ${project.path}` }, pt.USER_WHO);
  assert.ok('error' in ch && /danger check/.test(ch.error), JSON.stringify(ch));
  for (const outputs of ['../x.png', '/etc/passwd', '~/x']) assert.ok('error' in pt.updateProjectTool(t.id, { outputs }, pt.USER_WHO), outputs);
  assert.ok('error' in pt.updateProjectTool(t.id, { folder: '../up' }, pt.USER_WHO));
  // The script quotes the folder and outputs, and {topic} becomes the quoted variable.
  const s = tj.toolScript({ command: 'render {topic} --fast', folder: 'a b', outputs: "o'1.png" });
  assert.match(s, /cd 'a b' \|\| exit 1/);
  assert.match(s, /render "\$HELM_TOPIC" --fast/);
  assert.ok(!existsSync(join(SCRATCH, 'PWNED1')));
});

test('split: the web service records the run and writes a tool-run command; the runner takes it and runs it', async () => {
  const { setProcessRole } = await import('./role.ts');
  const { startRunnerLink } = await import('./runner.ts');
  const { registerProjectToolsApi } = await import('./projecttoolsapi.ts');
  const Fastify = (await import('fastify')).default;
  const app = Fastify();
  registerProjectToolsApi(app);
  const project = setup();
  const t = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Handed over', command: 'echo from the runner' }, pt.USER_WHO));
  setProcessRole('web');
  const res = await app.inject({ method: 'POST', url: `/api/tools/${t.id}/run`, payload: { topic: 'split' } });
  const runId = res.json().run_id as number;
  assert.ok(runId, res.body);
  assert.equal(pt.toolRuns(t.id)[0].status, 'starting');
  assert.ok(!workspaces.has(runId), 'the web service did not start it');
  const cmd = db.get("SELECT * FROM runner_commands WHERE op = 'tool-run' ORDER BY id DESC LIMIT 1")!;
  assert.deepEqual(JSON.parse(cmd.args), { runId });
  assert.equal(cmd.done_at, null);
  // The runner starts: it drains the command, and its handler starts the run.
  const link = startRunnerLink();
  try {
    for (let i = 0; i < 200 && !['done', 'failed'].includes(pt.toolRuns(t.id)[0].status); i++) await new Promise((r) => setTimeout(r, 10));
  } finally {
    await link.stop();
    setProcessRole('all');
  }
  const run = pt.toolRuns(t.id)[0];
  assert.equal(run.status, 'done', run.error);
  assert.equal(db.get('SELECT content FROM previews WHERE id = ?', run.preview!.id)!.content, 'from the runner');
  const done = db.get('SELECT done_at, error FROM runner_commands WHERE id = ?', cmd.id)!;
  assert.ok(done.done_at && !done.error, JSON.stringify(done));
  await app.close();
});

test('at runner start, runs a restart left behind fail with a plain reason and their workspace ended; live ones are left', async () => {
  const project = setup();
  const t = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Orphans', command: 'echo x' }, pt.USER_WHO));
  const host = hosts.localHost();
  const add = (fields: Record<string, unknown>) => {
    const id = pt.recordCommandRun(t, '', '', pt.USER_WHO);
    const keys = Object.keys(fields);
    if (keys.length) db.run(`UPDATE project_tool_runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k] as any), id);
    return id;
  };
  const ws = db.newId('hws');
  db.run("INSERT INTO host_workspaces (id, host_id, project_id, name, path, commit_sha, created_at, note) VALUES (?,?,?,?,?,?,?,'')", ws, host.id, project.id, 'tool-orphans-1', '/nowhere', 'abc', db.now());
  const job = (ended: number | null) => {
    const id = db.newId('job');
    db.run('INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, command, started_at, ended_at, helm_run) VALUES (?,?,?,?,?,?,?,1)', id, project.id, 'ag', 'ag', 'x', db.now(), ended);
    return id;
  };
  const parked = db.newId('job');
  db.run('INSERT INTO parked_commands (id, project_id, agent_id, command, cwd, host_id, resource, parked_at) VALUES (?,?,?,?,?,?,?,?)', parked, project.id, 'ag', 'x', '/', host.id, 'heavy', db.now());
  const ids = {
    staleStart: add({ at: db.now() - tj.STARTING_MS - 1000, workspace_id: ws }),
    freshStart: add({}),
    gone: add({ status: 'running', job_id: 'job_gone' }),
    ended: add({ status: 'running', job_id: job(db.now()) }),
    live: add({ status: 'running', job_id: job(null) }),
    parked: add({ status: 'queued', job_id: parked }),
    parkedDropped: add({ status: 'queued', job_id: 'job_dropped' }),
  };
  assert.equal(tj.sweepToolRuns(), 4);
  await new Promise((r) => setTimeout(r, 50));
  const row = (id: number) => db.get('SELECT * FROM project_tool_runs WHERE id = ?', id)!;
  assert.equal(row(ids.staleStart).status, 'failed');
  assert.equal(row(ids.staleStart).error, 'Helm restarted before it started; run it again.');
  assert.ok(row(ids.staleStart).preview_id, 'the failure is posted');
  assert.equal(db.get('SELECT state FROM host_workspaces WHERE id = ?', ws)!.state, 'failed', 'its workspace ended');
  assert.equal(row(ids.gone).error, 'Helm restarted while it ran; run it again.');
  assert.equal(row(ids.ended).status, 'failed');
  assert.equal(row(ids.parkedDropped).error, 'Helm restarted while it waited for its host; run it again.');
  for (const k of ['freshStart', 'live', 'parked'] as const) assert.notEqual(row(ids[k]).status, 'failed', k);

  // recoverJobs at boot: an unsupervised job is gone; its run fails and the director hears nothing.
  const lost = add({ status: 'running', job_id: job(null) });
  jobs.recoverJobs();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(row(lost).error, 'Helm restarted while it ran; run it again.');
  assert.deepEqual(notes, [], 'no agent was told');
});

test("a tool run outlives the director stopping: its job and claim stay, the lease renews, and ends with the job; Cancel and project Stop end it", async () => {
  const project = setup();
  const director = runtime.rootAgent(project);
  const host = hosts.localHost();
  // Jobs that stay running until the test ends them.
  const held: any[] = [];
  jobs.setLaunch((j) => void held.push(j));
  try {
    const t = ok(pt.createProjectTool(project.id, { ...TOOL, name: 'Heavy walk', command: 'HELM_RESOURCE=heavy echo walking' }, pt.USER_WHO));
    const start = async () => {
      const r = runProjectTool(t, '', pt.USER_WHO);
      if (!('run' in r)) throw new Error(JSON.stringify(r));
      for (let i = 0; i < 100 && !['running', 'queued'].includes(pt.toolRuns(t.id).find((x) => x.id === r.run)!.status); i++) await new Promise((res) => setTimeout(res, 10));
      return db.get('SELECT * FROM project_tool_runs WHERE id = ?', r.run)!;
    };
    const claimOf = () => db.get("SELECT * FROM host_claims WHERE agent_id = ? AND host_id = ? AND resource = 'heavy'", director.id, host.id);
    const r1 = await start();
    assert.equal(r1.status, 'running');
    assert.ok(claimOf(), 'the run holds the heavy slot under the director');
    assert.ok(jobs.isOwnJob(r1.job_id));

    // The director errors (or is interrupted, or closed): runtime.ts releases its claims. The run goes on.
    db.run("UPDATE agents SET status = 'error' WHERE id = ?", director.id);
    hosts.releaseAgentClaims(director.id);
    assert.equal(db.get('SELECT ended_at FROM running_commands WHERE id = ?', r1.job_id)!.ended_at, null, 'its job still runs');
    assert.ok(claimOf(), 'and keeps its claim');
    // With no agent activity, the minute sweep renews the lease rather than ending it.
    db.run('UPDATE host_claims SET expires_at = ?, idle_since = ? WHERE id = ?', db.now() + 1000, db.now() - 3600_000, claimOf()!.id);
    hosts.sweepLeases();
    assert.ok(claimOf(), 'not ended for an ended agent or idleness');
    assert.ok(Number(claimOf()!.expires_at) > db.now() + 60_000, 'renewed');
    // The job ends: the run is done and the claim goes.
    jobs.jobEnded(r1.job_id, { reason: 'exit', code: 0, minutes: 0, findings: '', retried: 0, filtered: null });
    for (let i = 0; i < 100 && db.get('SELECT status FROM project_tool_runs WHERE id = ?', r1.id)!.status !== 'done'; i++) await new Promise((res) => setTimeout(res, 10));
    assert.equal(db.get('SELECT status FROM project_tool_runs WHERE id = ?', r1.id)!.status, 'done');
    assert.equal(claimOf(), undefined, 'the claim ended with the job');

    // Queued behind another holder: the director stopping keeps its place; Cancel drops the parked job and the place.
    const other = runtime.createAgent(project, director, defaultStructure().roles.find((r) => r.id !== defaultStructure().root)!, 'Builder B', 'x');
    assert.ok(!('error' in hosts.claimHost(other.id, host.id, 'build', true)));
    const r2 = await start();
    assert.equal(r2.status, 'queued');
    hosts.releaseAgentClaims(director.id);
    assert.ok(db.get("SELECT 1 FROM resource_queue WHERE agent_id = ? AND resource = 'heavy'", director.id), 'its queue place stays');
    assert.equal(db.get('SELECT state FROM parked_commands WHERE id = ?', r2.job_id)!.state, 'parked');
    tj.cancelRun(Number(r2.id));
    assert.equal(db.get('SELECT status FROM project_tool_runs WHERE id = ?', r2.id)!.status, 'cancelled');
    assert.equal(db.get('SELECT state FROM parked_commands WHERE id = ?', r2.job_id)!.state, 'dropped');
    assert.equal(db.get("SELECT 1 FROM resource_queue WHERE agent_id = ? AND resource = 'heavy'", director.id), undefined, 'and its place');
    hosts.releaseHost(other.id);

    // Running: Cancel stops the job and frees the lease.
    const r3 = await start();
    assert.equal(r3.status, 'running');
    tj.cancelRun(Number(r3.id));
    assert.equal(db.get('SELECT status, error FROM project_tool_runs WHERE id = ?', r3.id)!.status, 'cancelled');
    assert.ok(db.get('SELECT ended_at FROM running_commands WHERE id = ?', r3.job_id)!.ended_at);
    assert.equal(claimOf(), undefined);

    // The user stops the project: its running tool run stops too.
    db.run("UPDATE agents SET status = 'idle' WHERE id = ?", director.id);
    const r4 = await start();
    const { stopAll } = await import('./projectmode.ts');
    assert.equal(await stopAll(project.id), null);
    const after = db.get('SELECT status, error FROM project_tool_runs WHERE id = ?', r4.id)!;
    assert.deepEqual([after.status, after.error], ['cancelled', 'Stopped: the project was stopped.']);
    assert.equal(claimOf(), undefined);
    assert.deepEqual(notes, []);
  } finally {
    jobs.setLaunch((j) => {
      const p = spawnSync('bash', ['-c', j.command], { encoding: 'utf8' });
      writeFileSync(j.outFile, `${p.stdout}${p.stderr}`);
      jobs.jobEnded(j.id, { reason: 'exit', code: p.status, minutes: 0, findings: '', retried: 0, filtered: null });
    });
  }
});
