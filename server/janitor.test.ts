import { SCRATCH } from './testenv.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The janitor (server/janitor.ts) against real scratch repositories: idle clean worktrees go with their branch kept,
 * dirty ones lose only ignored build output, anything in use or recent stays; a finished task's worktree goes at once;
 * the temporary folder sweep keeps to its owner, age and exclusions.
 */

const TMP = join(SCRATCH, 'tmp');
mkdirSync(TMP);
process.env.TMPDIR = TMP;
process.env.HELM_DATA = join(SCRATCH, 'data');
mkdirSync(process.env.HELM_DATA);

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const janitor = await import('./janitor.ts');
const disk = await import('./disk.ts');
janitor.janitorMeasure.du = async () => 1e6;
// Everything here was made a moment ago: idle means "any age" unless a test says otherwise; recent means a change
// dated an hour ahead.
Object.assign(janitor.janitorLimits, { idleMs: 0, dirtyIdleMs: 0, pressureIdleMs: 0, tmpIdleMs: 0 });

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv });
const file = (p: string, text = 'x') => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
};
const future = (p: string) => utimesSync(p, new Date(), new Date(Date.now() + 3600_000));
const branches = () => git(PROJ, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean);

const PROJ = join(SCRATCH, 'src', 'proj');
const WT = join(SCRATCH, 'src', 'proj-wt');
mkdirSync(PROJ, { recursive: true });
git(PROJ, 'init', '-q', '-b', 'master');
file(join(PROJ, '.gitignore'), 'target/\nnode_modules/\ndist/\nbuild/\nnotes/\n');
file(join(PROJ, 'src', 'a.ts'), 'export {}');
git(PROJ, 'add', '.');
git(PROJ, 'commit', '-qm', 'init');
file(join(PROJ, 'target', 'big.o'));

const wt = (name: string) => {
  git(PROJ, 'worktree', 'add', '-q', join(WT, name), '-b', name);
  return join(WT, name);
};
const commit = (dir: string) => {
  file(join(dir, `${Date.now()}.ts`));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'work');
};

const project = db.get('SELECT * FROM projects WHERE id = ?', (() => {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'Proj', PROJ, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  return id;
})())!;
const director = runtime.rootAgent(project);
const role = defaultStructure().roles.find((r) => r.id !== defaultStructure().root)!;

function makeTask(state: string, driver: string | null = null) {
  const id = db.newId('task');
  db.run('INSERT INTO tasks (id, project_id, title, state, driver_agent_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', id, project.id, 'T', state, driver, db.now(), db.now());
  return id;
}
function reg(path: string, agentId: string) {
  db.run('INSERT INTO artifacts (id, project_id, agent_id, path, kind, disposable, note, created_at) VALUES (?,?,?,?,?,?,?,?)', db.newId('art'), project.id, agentId, path, 'worktree', 0, '', db.now());
}

test('sweep: idle clean worktrees go with their branch kept; dirty ones lose only build output; in use or recent stay', async () => {
  // Clean, with a commit master does not have (as after a rebase or squash merge), idle.
  const idle = wt('idle-unmerged');
  commit(idle);
  file(join(idle, 'target', 'x.o')); // ignored: does not make it dirty, goes with it
  // Dirty and idle: a changed tracked file, an untracked note, ignored build output at the top and deeper.
  const dirty = wt('dirty-idle');
  file(join(dirty, 'src', 'a.ts'), 'changed');
  file(join(dirty, 'draft.md'), 'my notes');
  file(join(dirty, 'target', 'debug', 'x.o'));
  file(join(dirty, 'web', 'node_modules', 'm', 'index.js'));
  file(join(dirty, 'notes', 'keep.txt')); // ignored, but not build output
  // Clean but changed a moment ago.
  const recent = wt('recent');
  future(join(recent, 'src', 'a.ts'));
  // Clean and idle, but its branch names an open task.
  const task = makeTask('paused');
  const named = wt(`${task}-work`);
  // Clean and idle, registered by an agent on an open (scheduled) task.
  const worker = runtime.createAgent(project, director, role, 'Worker', 'Working.');
  db.run("UPDATE agents SET status = 'done' WHERE id = ?", worker.id);
  makeTask('scheduled', worker.id);
  const byTask = wt('by-task');
  reg(byTask, worker.id);
  // Clean and idle, registered by an unfinished agent with no task.
  const live = runtime.createAgent(project, director, role, 'Live', 'Working.');
  const used = wt('used');
  reg(used, live.id);
  // Detached at a commit no branch holds.
  const detached = wt('detached');
  commit(detached);
  git(detached, 'checkout', '-q', '--detach');
  git(PROJ, 'branch', '-D', 'detached');

  const res = await janitor.sweep({ pressure: false, tmpRoot: join(SCRATCH, 'no-tmp') });
  const p = res.projects.find((x) => x.projectId === project.id)!;
  const gone = p.removed.map((g) => g.path);

  assert.ok(!existsSync(idle), 'the idle clean worktree is removed');
  assert.ok(branches().includes('idle-unmerged'), 'its unmerged branch is kept');
  assert.ok(gone.includes(idle));

  assert.ok(existsSync(dirty), 'the dirty worktree stays');
  assert.ok(!existsSync(join(dirty, 'target')) && !existsSync(join(dirty, 'web', 'node_modules')), 'its build output is gone');
  assert.equal(readFileSync(join(dirty, 'src', 'a.ts'), 'utf8'), 'changed');
  assert.equal(readFileSync(join(dirty, 'draft.md'), 'utf8'), 'my notes');
  assert.ok(existsSync(join(dirty, 'notes', 'keep.txt')), 'ignored files that are not build output stay');

  for (const kept of [recent, named, byTask, used, detached]) assert.ok(existsSync(kept), `${kept} is kept`);
  const why = (path: string) => p.kept.find((k) => k.path === path)?.reason ?? '';
  assert.match(why(recent), /recently/);
  assert.match(why(named), /open task/);
  assert.match(why(byTask), /open task/);
  assert.match(why(used), /in use by Live/);
  assert.match(why(detached), /detached/);

  assert.ok(existsSync(join(PROJ, 'target', 'big.o')), 'the main checkout is never touched');

  // One journal line for the project, and the state System › Disk shows.
  const j = db.all("SELECT title, body FROM journal WHERE project_id = ? AND title LIKE 'Disk cleanup%'", project.id);
  assert.equal(j.length, 1);
  assert.match(j[0].title, /1 idle worktree and 2 build output folders/);
  assert.match(j[0].body, /branch idle-unmerged kept/);
  const s = disk.diskStatus().sweep!;
  assert.equal(s.worktrees, 1);
  assert.equal(s.build, 2);
  assert.ok(s.freed > 0);
});

test('sweep: under pressure the idle time drops', async () => {
  janitor.janitorLimits.idleMs = 10 * 3600_000;
  const w = wt('two-hours');
  await janitor.sweep({ pressure: false, tmpRoot: join(SCRATCH, 'no-tmp') });
  assert.ok(existsSync(w), 'kept: not idle for the normal time');
  await janitor.sweep({ pressure: true, tmpRoot: join(SCRATCH, 'no-tmp') });
  assert.ok(!existsSync(w), 'removed under pressure');
  assert.ok(branches().includes('two-hours'));
  janitor.janitorLimits.idleMs = 0;
});

test('a finished task: its clean worktree goes at once, even changed a moment ago', async () => {
  janitor.janitorLimits.idleMs = 10 * 3600_000;
  const driver = runtime.createAgent(project, director, role, 'Builder', 'Building.');
  const task = makeTask('active', driver.id);
  const mine = wt(`${task}-feature`);
  commit(mine);
  const registered = wt('registered-by-driver');
  reg(registered, driver.id);
  const other = wt('someone-else');
  db.run("UPDATE tasks SET state = 'done' WHERE id = ?", task);
  const gone = (await janitor.afterTaskDone(task)).map((g) => g.path);
  assert.ok(!existsSync(mine) && !existsSync(registered), 'both of the task\'s worktrees are removed');
  assert.deepEqual(gone.sort(), [mine, registered].sort());
  assert.ok(branches().includes(`${task}-feature`), 'the branch is kept');
  assert.ok(existsSync(other), 'another worktree is not the task\'s');
  janitor.janitorLimits.idleMs = 0;
});

test('temporary folder: owner, age and exclusions', async () => {
  const T = join(SCRATCH, 'tmp-sweep');
  file(join(T, 'old-scratch', 'data.bin'));
  file(join(T, 'old.log'));
  file(join(T, 'fresh', 'x'));
  future(join(T, 'fresh', 'x'));
  file(join(T, 'helm-test-123', 'x'));
  file(join(T, 'claude-1000', 'x'));
  file(join(T, 'tmux-1000', 'x'));
  file(join(T, 'clone', '.git', 'HEAD'), 'ref: refs/heads/master');
  // Someone else's entries: nothing goes.
  assert.deepEqual(await janitor.sweepTmp(T, new Set(), 99999), []);
  assert.ok(existsSync(join(T, 'old-scratch')));
  const gone = (await janitor.sweepTmp(T)).map((g) => g.path).sort();
  assert.deepEqual(gone, [join(T, 'old-scratch'), join(T, 'old.log')]);
  for (const kept of ['fresh', 'helm-test-123', 'claude-1000', 'tmux-1000', 'clone']) assert.ok(existsSync(join(T, kept)), `${kept} is kept`);
  // Age: with a day's limit, a folder made now stays.
  file(join(T, 'new-scratch', 'x'));
  janitor.janitorLimits.tmpIdleMs = 24 * 3600_000;
  assert.deepEqual(await janitor.sweepTmp(T), []);
  janitor.janitorLimits.tmpIdleMs = 0;
});
