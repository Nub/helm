import { SCRATCH } from './testenv.ts';
// Project rules (rulestore.ts, rules.ts): a command rule refuses at jobGate, a path rule refuses an edit and a finish
// whose diff touches it (shell edits too), a finish rule needs its preview, command or tile; the cap and near duplicates
// are refused; refusals are counted. `node --test server/rules.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const jobs = await import('./hostjobs.ts');
const { setSetting } = await import('./settings.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const store = await import('./rulestore.ts');
const { finishRulesGate } = await import('./rules.ts');

const USER = { author: 'user' as const, name: 'You' };
let repoN = 0;

function setup() {
  const repo = join(SCRATCH, `rules-repo-${++repoN}`);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  mkdirSync(join(repo, 'assets'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, 'package-lock.json'), '{}\n');
  writeFileSync(join(repo, 'assets', 'a.png'), 'x');
  writeFileSync(join(repo, 'main.ts'), 'x\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'rules', repo, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  assert.equal(setSetting(id, 'spec_adherence', 'none'), null);
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const a = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder', 'Work.');
  const t = tasks.createTask(id, { title: 'Work', state: 'active', origin: 'director', description: 'x', driver_agent_id: a.id } as any, USER);
  db.run("UPDATE agents SET task_id = ?, status = 'working' WHERE id = ?", t.id, a.id);
  // Its worktree is the repository itself: uncommitted changes count as the task's.
  db.run("INSERT INTO artifacts (id, project_id, agent_id, path, kind, disposable, note, created_at) VALUES (?,?,?,?,'worktree',0,'',?)", db.newId('art'), id, a.id, repo, db.now());
  const builder = db.get('SELECT * FROM agents WHERE id = ?', a.id)!;
  const rt = { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any;
  const caller = (agentId: string, role: string, parent: string | null) => {
    const tools = helmTools(agentId, rt, toolAccess(s, role, parent));
    return async (name: string, input: Record<string, unknown>) => {
      const r: any = await tools.find((x: any) => x.name === name)!.handler(input, {});
      return { text: r.content[0].text as string, error: !!r.isError };
    };
  };
  const ranBash = (command: string) =>
    db.run("INSERT INTO events (project_id, agent_id, ts, kind, data) VALUES (?,?,?,'tool',?)", id, builder.id, db.now(), JSON.stringify({ id: db.newId('tu'), name: 'Bash', summary: command, input: JSON.stringify({ command }), sub: false }));
  return { id, repo, project, builder, task: tasks.getTask(t.id)!, ranBash, asBuilder: caller(builder.id, 'builder', director.role_id), asDirector: caller(director.id, director.role_id, null) };
}

const count = (projectId: string, name: string) => Number(db.get('SELECT refusals FROM project_rules WHERE project_id = ? AND name = ?', projectId, name)?.refusals ?? -1);
const DONE = { summary: 'Done.', nothing_learned: true };

test('a command rule refuses a matching builder command at jobGate with its message, counted; others run', async () => {
  const s = setup();
  const res = await s.asDirector('set_rule', { name: 'no-full-suite', kind: 'command', pattern: '^npm test\\b', reason: 'builders kept running the full suite', message: 'Run only your task\'s check; the director runs the full suite.' });
  assert.equal(res.error, false, res.text);
  const why = jobs.jobGate(s.builder, { command: 'npm test 2>&1 | tail' }, 'tu-r1', s.repo);
  assert.match(why!, /Refused by the project rule "no-full-suite".*Run only your task's check/);
  assert.equal(count(s.id, 'no-full-suite'), 1);
  assert.equal(jobs.jobGate(s.builder, { command: 'npm run typecheck' }, 'tu-r2', s.repo), null);
  assert.equal(count(s.id, 'no-full-suite'), 1);
});

test('a path rule refuses an Edit or Write of its files, and a finish while the diff touches them (a shell edit), until reverted', async () => {
  const s = setup();
  assert.ok('rule' in store.saveRule(s.id, { name: 'lockfile', kind: 'path', paths: ['package-lock.json'], reason: 'agents hand-edited it', message: 'Change package.json and run npm install.' }, 'Director'));
  const why = store.editRuleGate(s.id, { file_path: join(s.repo, 'package-lock.json') });
  assert.match(why!, /"lockfile": package-lock\.json may not be changed\. Change package\.json/);
  assert.equal(store.editRuleGate(s.id, { file_path: 'main.ts' }, s.repo), null);
  assert.match(store.editRuleGate(s.id, { notebook_path: 'package-lock.json' }, s.repo)!, /lockfile/);
  assert.equal(count(s.id, 'lockfile'), 2);
  // Changed from the shell: complete_task is refused.
  writeFileSync(join(s.repo, 'package-lock.json'), '{"x":1}\n');
  const r1 = await s.asBuilder('complete_task', DONE);
  assert.equal(r1.error, true);
  assert.match(r1.text, /"lockfile": the task changes package-lock\.json/);
  assert.equal(count(s.id, 'lockfile'), 3);
  execFileSync('git', ['-C', s.repo, 'checkout', 'package-lock.json']);
  const r2 = await s.asBuilder('complete_task', DONE);
  assert.equal(r2.error, false, r2.text);
});

test('a finish rule needs its preview kind, its command, or its tile when the diff touches its paths', async () => {
  const s = setup();
  const save = (input: Parameters<typeof store.saveRule>[1]) => assert.ok('rule' in store.saveRule(s.id, input, 'Director'));
  save({ name: 'assets-chart', kind: 'finish', paths: ['assets/**'], needs: 'preview', need: 'chart', reason: 'asset changes shipped unmeasured', message: 'Post the size chart (post_preview kind chart).' });
  save({ name: 'main-bench', kind: 'finish', paths: ['main.ts'], needs: 'command', need: 'npm run bench', reason: 'perf regressions', message: 'Run npm run bench.' });
  save({ name: 'docs-tile', kind: 'finish', paths: ['docs/**'], needs: 'tile', need: 'Bundle size', reason: 'stale tile', message: 'Refresh the Bundle size tile.' });
  // Untouched paths: nothing needed.
  assert.equal(await finishRulesGate(s.task, s.builder.id, ['README.md']), null);
  // Preview: an image is not a chart.
  const why = await finishRulesGate(s.task, s.builder.id, ['assets/b.png']);
  assert.match(why!, /"assets-chart".*needs a chart preview on the task.*Post the size chart/);
  db.run("INSERT INTO previews (id, project_id, kind, title, created_at, task_id) VALUES (?,?,'image','shot',?,?)", db.newId('pv'), s.id, db.now(), s.task.id);
  assert.ok(await finishRulesGate(s.task, s.builder.id, ['assets/b.png']));
  db.run("INSERT INTO previews (id, project_id, kind, title, created_at, task_id) VALUES (?,?,'chart','sizes',?,?)", db.newId('pv'), s.id, db.now(), s.task.id);
  assert.equal(await finishRulesGate(s.task, s.builder.id, ['assets/b.png']), null);
  assert.equal(count(s.id, 'assets-chart'), 2);
  // Command.
  assert.match((await finishRulesGate(s.task, s.builder.id, ['main.ts']))!, /"main-bench".*a run of `npm run bench`/);
  s.ranBash('cd /w && npm run bench 2>&1 | tail');
  assert.equal(await finishRulesGate(s.task, s.builder.id, ['main.ts']), null);
  // Tile: refreshed on this task.
  assert.match((await finishRulesGate(s.task, s.builder.id, ['docs/x.md']))!, /"docs-tile".*Bundle size/);
  const dash = db.newId('dash');
  db.run('INSERT INTO dashboards (id, project_id, title, created_at, updated_at) VALUES (?,?,?,?,?)', dash, s.id, 'Main', db.now(), db.now());
  const tile = db.newId('tile');
  db.run("INSERT INTO tiles (id, dashboard_id, project_id, kind, title, created_at, updated_at) VALUES (?,?,?,'number','Bundle size',?,?)", tile, dash, s.id, db.now(), db.now());
  db.run("INSERT INTO tile_history (tile_id, project_id, data, task_id, created_at) VALUES (?,?,'{}',?,?)", tile, s.id, s.task.id, db.now());
  assert.equal(await finishRulesGate(s.task, s.builder.id, ['docs/x.md']), null);
  // Through complete_task, from the real diff: an asset changed in the work tree, the chart is there.
  writeFileSync(join(s.repo, 'main.ts'), 'y\n');
  db.run("DELETE FROM events WHERE agent_id = ?", s.builder.id);
  const r = await s.asBuilder('complete_task', DONE);
  assert.equal(r.error, true);
  assert.match(r.text, /Refused by the project rule "main-bench"/);
});

test('the cap of eight and near duplicates are refused; the same name replaces, keeping its count; remove drops it', async () => {
  const s = setup();
  const base = { reason: 'r', message: 'm' };
  assert.match((store.saveRule(s.id, { ...base, name: 'x', kind: 'command', pattern: '.*' }, 'D') as any).error, /every command/);
  assert.match((store.saveRule(s.id, { ...base, name: 'x', kind: 'command', pattern: 'npm' , reason: '' }, 'D') as any).error, /reason/);
  for (let i = 0; i < 8; i++) assert.ok('rule' in store.saveRule(s.id, { ...base, name: `c${i}`, kind: 'command', pattern: `cmd${i}` }, 'D'));
  const full = store.saveRule(s.id, { ...base, name: 'c9', kind: 'command', pattern: 'other' }, 'D');
  assert.match((full as any).error, /at most 8 rules/);
  // Replacing one at the cap is fine, and keeps its refusals.
  assert.ok(store.commandRuleGate(s.id, 'cmd3 --x'));
  assert.ok('rule' in store.saveRule(s.id, { ...base, name: 'c3', kind: 'command', pattern: 'cmd3 ' }, 'D'));
  assert.equal(count(s.id, 'c3'), 1);
  assert.ok(store.removeRule(s.id, 'c7'));
  assert.ok(store.removeRule(s.id, 'c6'));
  // Near duplicates: the same pattern, a path already guarded, a finish rule over the same paths.
  assert.match((store.saveRule(s.id, { ...base, name: 'dup', kind: 'command', pattern: 'CMD1' }, 'D') as any).error, /Too close to the rule "c1"/);
  assert.ok('rule' in store.saveRule(s.id, { ...base, name: 'p1', kind: 'path', paths: ['a/**', 'b.txt'] }, 'D'));
  assert.match((store.saveRule(s.id, { ...base, name: 'p2', kind: 'path', paths: ['b.txt'] }, 'D') as any).error, /Too close to the rule "p1"/);
  const r = await s.asDirector('set_rule', { name: 'f2', kind: 'finish', paths: ['a/**', 'b.txt'], needs: 'command', need: 'make x', ...base });
  assert.equal(r.error, false, r.text);
  const r2 = await s.asDirector('set_rule', { name: 'f3', kind: 'finish', paths: ['b.txt', 'a/**'], needs: 'preview', ...base });
  assert.match(r2.text, /Too close to the rule "f2"/);
  assert.equal((await s.asDirector('set_rule', { name: 'f2', remove: true })).error, false);
  // Builders see each as one line in their system prompt.
  assert.match(store.rulesPrompt(s.id, false), /- c1: commands matching \/cmd1\/ are refused \(r\)/);
});
