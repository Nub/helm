import { SCRATCH } from './testenv.ts';
// Baselines (baselines.ts, baselinestore.ts): one run per commit and conditions however many tasks ask, a stored result
// returned without running anything, stale on a driver change, an agent's own duplicate run refused by jobGate, and the
// recipe rules (cap, near duplicates). `node --test server/baselines.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const jobs = await import('./hostjobs.ts');
const stats = await import('./hoststats.ts');
const store = await import('./baselinestore.ts');
const bl = await import('./baselines.ts');

const USER = { author: 'user' as const, name: 'You' };
const notes: { to: string; text: string }[] = [];
jobs.onJobNote((to, text) => void notes.push({ to, text }));
const prepared: string[] = [];
// Stand-in for the workspace and the job: the run is "running" under a live command row.
bl.setPrepare(async (id, project, _r, _c, agent) => {
  prepared.push(id);
  const job = db.newId('job');
  db.run('INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, command, started_at, helm_run) VALUES (?,?,?,?,?,?,1)', job, project.id, agent.id, agent.id, 'bash baseline.sh', db.now());
  db.run("UPDATE baseline_runs SET status = 'running', job_id = ? WHERE id = ?", job, id);
});

const repo = join(SCRATCH, 'baseline-repo');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
mkdirSync(repo, { recursive: true });
execFileSync('git', ['init', '-q', repo]);
git('config', 'user.email', 't@t');
git('config', 'user.name', 't');
writeFileSync(join(repo, 'bench.txt'), 'one\n');
git('add', '.');
git('commit', '-qm', 'one');
const HEAD = git('rev-parse', 'HEAD');

const setDriver = (driver: string) => db.run('UPDATE hosts SET stats = ? WHERE id = ?', JSON.stringify({ gpus: [], gpu_info: { name: 'RTX 4090', driver } }), hosts.localHost().id);

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'bl', repo, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  hosts.attachHost(id, hosts.localHost().id);
  const builder = (n: string) => {
    const a = runtime.createAgent(project, runtime.rootAgent(project), s.roles.find((r) => r.id === 'builder')!, n, 'Run.');
    const t = tasks.createTask(id, { title: `Task ${n}`, state: 'active', origin: 'director', description: 'x', driver_agent_id: a.id } as any, USER);
    db.run('UPDATE agents SET task_id = ? WHERE id = ?', t.id, a.id);
    return db.get('SELECT * FROM agents WHERE id = ?', a.id)!;
  };
  const res = store.saveRecipe(id, { name: 'perf-main', kind: 'perf', command: 'make bench', runs: 3 }, 'Director', () => true);
  assert.ok('recipe' in res);
  return { project, a: builder('A'), b: builder('B') };
}

/** The run ends: three logs of numbers come back. */
async function endRun(runId: string) {
  const dir = join(SCRATCH, runId);
  mkdirSync(join(dir, 'out', 'baseline'), { recursive: true });
  [140, 146, 143].forEach((fps, i) => writeFileSync(join(dir, 'out', 'baseline', `run-${i + 1}.log`), `warming up\nBASELINE fps ${fps} fps\nBASELINE frame_ms ${(1000 / fps).toFixed(2)} ms\n`));
  const row = db.get('SELECT * FROM baseline_runs WHERE id = ?', runId)!;
  await bl.finish(row, { reason: 'exit', code: 0, minutes: 0, findings: '', retried: 0, filtered: null }, dir);
}

test('two tasks asking for the same baseline on the same commit cause one run; the second ask after it returns the stored result', async () => {
  setDriver('550.54');
  const s = setup();
  prepared.length = 0;
  notes.length = 0;
  const first = await bl.getBaseline(s.a.id, 'perf-main');
  const second = await bl.getBaseline(s.b.id, 'perf-main');
  assert.match(first.text, /measures it once now/);
  assert.match(second.text, /you joined that run/);
  assert.equal(prepared.length, 1);
  const run = db.get('SELECT * FROM baseline_runs WHERE id = ?', prepared[0])!;
  assert.equal(run.commit_sha, HEAD);
  assert.equal(run.driver, '550.54');
  await endRun(run.id);
  const done = db.get('SELECT * FROM baseline_runs WHERE id = ?', run.id)!;
  assert.equal(done.status, 'done');
  const res = JSON.parse(done.result);
  assert.deepEqual(res.metrics.map((m: any) => [m.name, m.median, m.min, m.max, m.n]), [['fps', 143, 140, 146, 3], ['frame_ms', 6.99, 6.85, 7.14, 3]]);
  // Both askers are told, once each; a chart preview is posted and the tasks record what they compared against.
  assert.deepEqual(notes.map((n) => n.to).sort(), [s.a.id, s.b.id].sort());
  assert.match(notes[0].text, /fps: median 143 fps, min 140, max 146, spread 4\.2% over 3 runs/);
  assert.equal(JSON.parse(done.previews).length, 1);
  assert.equal(db.get('SELECT kind FROM previews WHERE id = ?', JSON.parse(done.previews)[0])?.kind, 'chart');
  assert.ok(db.get("SELECT 1 FROM task_messages WHERE task_id = ? AND body LIKE 'Compared against baseline \"perf-main\"%'", s.b.task_id));
  // Asked again: stored, nothing run.
  const again = await bl.getBaseline(s.b.id, 'perf-main');
  assert.match(again.text, /Stored: nothing was run\./);
  assert.equal(prepared.length, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND body LIKE 'Compared against%'", s.b.task_id)?.n, 1);
  assert.equal(store.baselinesView(s.project.id)[0].runs_list[0].stale, null);
});

test('a driver change makes a perf baseline stale: the next ask measures again', async () => {
  setDriver('550.54');
  const s = setup();
  prepared.length = 0;
  await bl.getBaseline(s.a.id, 'perf-main');
  await endRun(prepared[0]);
  setDriver('560.10');
  const view = store.baselinesView(s.project.id)[0].runs_list[0];
  assert.equal(view.stale, 'the driver changed (550.54 → 560.10)');
  const next = await bl.getBaseline(s.a.id, 'perf-main');
  assert.match(next.text, /measures it once now/);
  assert.equal(prepared.length, 2);
  // Older than three days is stale too.
  const r = store.recipe(s.project.id, 'perf-main')!;
  const row = db.get('SELECT * FROM baseline_runs WHERE id = ?', prepared[0])!;
  const c = store.conditionsFor(s.project.id, r, HEAD) as any;
  assert.equal(store.staleWhy(row, { ...c, driver: '550.54' }, 'perf', undefined, Number(row.finished_at) + store.FRESH_MS + 1), 'it is over 3 days old');
});

test('jobGate refuses an agent\'s own run of a stored baseline at a clean commit, and points to get_baseline', async () => {
  setDriver('550.54');
  const s = setup();
  prepared.length = 0;
  await bl.getBaseline(s.a.id, 'perf-main');
  await endRun(prepared[0]);
  const why = jobs.jobGate(s.b, { command: 'cd bench && make bench 2>&1 | tail -20' }, 'tu1', repo);
  assert.match(why ?? '', /^Refused: this measures the baseline "perf-main" at \w{7}, which Helm already has stored.*get_baseline/);
  // Another command, or the agent's own change (uncommitted edits), runs.
  assert.equal(jobs.jobGate(s.b, { command: 'make test' }, 'tu2', repo), null);
  writeFileSync(join(repo, 'bench.txt'), 'changed\n');
  assert.equal(jobs.jobGate(s.b, { command: 'make bench' }, 'tu3', repo), null);
  git('checkout', 'bench.txt');
  // Stale (driver changed): measuring it again is allowed.
  setDriver('560.10');
  assert.equal(jobs.jobGate(s.b, { command: 'make bench' }, 'tu4', repo), null);
});

test('recipes: near duplicates and the cap are refused; a recipe change changes the key', () => {
  const s = setup();
  const ok = () => true;
  assert.match((store.saveRecipe(s.project.id, { name: 'perf-two', kind: 'perf', command: 'make  bench' }, 'D', ok) as any).error, /Too close to the baseline "perf-main" \(the same command\)/);
  assert.match((store.saveRecipe(s.project.id, { name: 'perf-two', kind: 'perf', command: 'cargo bench' }, 'D', ok) as any).error, /also perf on this machine/);
  assert.match((store.saveRecipe(s.project.id, { name: 'r', kind: 'render', command: 'x', files: ['/etc'] }, 'D', ok) as any).error, /under out\/ or src\//);
  assert.match((store.saveRecipe(s.project.id, { name: 'p', kind: 'perf', command: 'y', host: 'nowhere' }, 'D', () => false) as any).error, /not one of this project's hosts/);
  for (let i = 0; i < 7; i++) assert.ok('recipe' in store.saveRecipe(s.project.id, { name: `render-${i}`, kind: 'render', command: `render ${i}`, host: `h${i}` }, 'D', ok));
  assert.match((store.saveRecipe(s.project.id, { name: 'one-more', kind: 'render', command: 'render x', host: 'hx' }, 'D', ok) as any).error, /at most 8 baselines/);
  const before = store.recipeHash(store.recipe(s.project.id, 'perf-main')!);
  store.saveRecipe(s.project.id, { name: 'perf-main', kind: 'perf', command: 'make bench', runs: 5 }, 'D', ok);
  assert.notEqual(store.recipeHash(store.recipe(s.project.id, 'perf-main')!), before);
  assert.ok(store.removeRecipe(s.project.id, 'perf-main'));
  assert.match(store.baselinesPrompt(s.project.id, false), /render-0, render-1/);
});

test('host stats carry the GPU and driver: nvidia-smi, or macOS chip and version', () => {
  assert.deepEqual(stats.parseUnixStats('@os\nLinux\n@gpuinfo\nNVIDIA GeForce RTX 4090, 550.54.14\n').gpu_info, { name: 'NVIDIA GeForce RTX 4090', driver: '550.54.14' });
  assert.deepEqual(stats.parseUnixStats('@os\nDarwin\n@chip\nApple M2 Max\n14.5\n@gpuinfo\n').gpu_info, { name: 'Apple M2 Max', driver: 'macOS 14.5' });
  assert.equal(stats.parseUnixStats('@os\nLinux\n').gpu_info, null);
});
