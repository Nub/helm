import { SCRATCH } from './testenv.ts';
// The project's tools (projecttools.ts): create, change and remove (by tool and by the user), a run files a Scheduled
// Routine task carrying the topic and linked back to the card, find kind tool, matching tools in a builder's brief, and
// the director's prompt and its upgrade.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { defaultStructure, buildSystemPrompt, migrateRolePrompts, DIRECTOR_REVIEW_NEW, DIRECTOR_REVIEW_OLD } = await import('./structure.ts');
// Older prompts also predate the removal of reviews (structure.ts DIRECTOR_PROMPT_REVIEWS).
// Older prompts had neither the review change nor the meter rule (meter.ts).
const unreview = (p: string) => p.replace(DIRECTOR_REVIEW_NEW, DIRECTOR_REVIEW_OLD).replace(/\n- After each turn a <helm-meter>[^\n]*/, "").replace(/ A <glossary-note>[^\n]*?ignore it if not\./, "");
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const pt = await import('./projecttools.ts');
const { runProjectTool } = await import('./projecttoolsrun.ts');
const { findInProject, setRankedSearchOn } = await import('./search.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { workerBrief } = await import('./freshworker.ts');
const { resolveRef } = await import('./refs.ts');
const { touchesOf } = await import('./subagents.ts');

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'tools', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const structure = defaultStructure();
  const role = structure.roles.find((r) => r.id !== structure.root)!;
  const builder = runtime.createAgent(project, director, role, 'Builder A', 'Build it.');
  const task = tasks.createTask(id, { title: 'Frame time walkthrough', state: 'active', origin: 'director', description: 'x', driver_agent_id: builder.id } as any, tasks.USER);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', task.id, builder.id);
  return { project, director: db.get('SELECT * FROM agents WHERE id = ?', director.id)!, builder: db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, task, structure };
}

const rt = { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} };
function toolsFor(agent: any) {
  const project = db.get('SELECT * FROM projects WHERE id = ?', agent.project_id)!;
  const list = helmTools(agent.id, rt as any, toolAccess(JSON.parse(project.structure), agent.role_id, agent.parent_id));
  return async (name: string, input: Record<string, unknown>) => {
    const t = list.find((x: any) => x.name === name);
    if (!t) return { text: 'missing', error: true };
    const res: any = await t.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
}
const ok = <T>(r: { tool: T } | { error: string }): T => {
  if ('error' in r) throw new Error(r.error);
  return r.tool;
};
const BENCH = { name: 'Bench walk', purpose: 'Walks the benchmark scene and charts frame times.', when_to_use: 'When a change may affect rendering speed.', command: 'npm run bench -- --walk', folder: 'bench', duration: '3 min', produces: 'a frame time chart' };
const DECK = { name: 'Notes deck', purpose: 'Turns notes into slides.', when_to_use: 'When presenting a design.', steps: '- Collect notes\n- Render slides', duration: '3 min' };

test('a duration that already says about/around/~ is not prefixed again', () => {
  assert.equal(pt.durationText('30 min'), 'about 30 min');
  assert.equal(pt.durationText('about 30 min'), 'about 30 min');
  assert.equal(pt.durationText('~30 min'), '~30 min');
  assert.equal(pt.durationText('Around 2 h'), 'Around 2 h');
  assert.equal(pt.durationText('roughly 5 min'), 'roughly 5 min');
  assert.equal(pt.durationText('aboutface drill'), 'about aboutface drill');
  const { project, task } = setup();
  const t = ok(pt.createProjectTool(project.id, { ...BENCH, duration: 'about 30 min', task: task.id }, pt.USER_WHO));
  assert.equal(pt.howLine(t), '`npm run bench -- --walk` in bench about 30 min');
});

test('create, change and remove; names are unique per project in any case', () => {
  const { project, task } = setup();
  const t = ok(pt.createProjectTool(project.id, { ...BENCH, task: task.id }, pt.USER_WHO));
  assert.equal(t.kind, 'command');
  assert.equal(t.task_id, task.id);
  assert.equal(pt.resolveProjectTool(project.id, 'BENCH WALK')?.id, t.id);
  assert.equal(pt.resolveProjectTool(project.id, `[[${t.id}]]`)?.id, t.id);
  const dup = pt.createProjectTool(project.id, { ...BENCH, name: 'bench walk' }, pt.USER_WHO);
  assert.ok('error' in dup && dup.error.includes(t.id), JSON.stringify(dup));
  assert.ok('error' in pt.createProjectTool(project.id, { name: 'Guided', purpose: 'p', when_to_use: 'w', kind: 'guided' }, pt.USER_WHO), 'a guided tool needs steps');
  const g = ok(pt.createProjectTool(project.id, { name: 'Notes deck', purpose: 'Turns notes into slides.', when_to_use: 'When presenting a design.', steps: '- Collect notes\n- Render slides' }, pt.USER_WHO));
  assert.equal(g.kind, 'guided');
  const ch = ok(pt.updateProjectTool(t.id, { duration: '5 min', name: 'Bench walkthrough' }, pt.USER_WHO));
  assert.equal(ch.duration, '5 min');
  assert.equal(pt.updateProjectTool(t.id, { duration: '5 min' }, pt.USER_WHO).hasOwnProperty('note'), true);
  assert.deepEqual(pt.toolHistory(t.id).map((h) => h.action), ['changed', 'created']);
  assert.match(pt.toolHistory(t.id)[0].detail, /renamed from "Bench walk", duration/);
  assert.equal(resolveRef(t.id)?.href, `#/p/${project.id}/tools/${t.id}`);
  assert.equal(resolveRef(t.id)?.title, 'Bench walkthrough');
  ok(pt.removeProjectTool(g.id, pt.USER_WHO));
  assert.deepEqual(pt.listProjectTools(project.id).map((x) => x.name), ['Bench walkthrough']);
  // Another project may use the same name.
  ok(pt.createProjectTool(setup().project.id, BENCH, pt.USER_WHO));
});

test('a guided run files a Scheduled Routine task with the steps and topic, linked back to the card with its preview', () => {
  const { project } = setup();
  const t = ok(pt.createProjectTool(project.id, DECK, pt.USER_WHO));
  const r = runProjectTool(t, '  the new  shadow pass ', pt.USER_WHO);
  if ('error' in r) throw new Error(r.error);
  if (!('task' in r)) throw new Error('a guided tool files a task');
  const task = tasks.getTask(r.task.id)!;
  assert.equal(task.state, 'scheduled');
  assert.equal(task.tier, 'routine');
  assert.equal(task.title, 'Run Notes deck: the new shadow pass');
  assert.match(task.description, new RegExp(`\\[\\[${t.id}\\]\\]`));
  assert.match(task.description, /on this topic: the new shadow pass/);
  assert.match(task.description, /Render slides/);
  assert.match(task.description, /preview/);
  assert.match(task.check_how, /preview/);
  assert.deepEqual(touchesOf(task), ['(run of Notes deck)']);
  let runs = pt.toolRuns(t.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].task_id, task.id);
  assert.equal(runs[0].topic, 'the new shadow pass');
  assert.equal(runs[0].preview, null);
  const pv = db.newId('pv');
  db.run("INSERT INTO previews (id, project_id, kind, title, created_at, task_id) VALUES (?,?,'image','Frame times',?,?)", pv, project.id, db.now(), task.id);
  runs = pt.toolRuns(t.id);
  assert.equal(runs[0].preview?.id, pv);
  assert.equal(pt.toolsWithLastRun(project.id)[0].last_run?.preview?.id, pv);
  assert.equal(pt.toolHistory(t.id)[0].action, 'ran');
  assert.ok('error' in runProjectTool(t, 'x'.repeat(pt.TOPIC_MAX + 1), pt.USER_WHO));
});

test('set_project_tool for directors and builders, run_project_tool for directors only', async () => {
  const { director, builder, task } = setup();
  const dir = toolsFor(director);
  const b = toolsFor(builder);
  assert.equal((await b('run_project_tool', { tool: 'x' })).text, 'missing');
  const c = await b('set_project_tool', BENCH);
  assert.ok(!c.error, c.text);
  const id = /\[\[(tool_[0-9a-f]{10})\]\]/.exec(c.text)![1];
  assert.equal(pt.getProjectTool(id)!.task_id, task.id, 'built by the builder\'s task');
  const ch = await dir('set_project_tool', { tool: `[[${id}]]`, host: 'zbook' });
  assert.ok(!ch.error && ch.text.includes('on zbook'), ch.text);
  ok(pt.createProjectTool(director.project_id, DECK, pt.USER_WHO));
  const run = await dir('run_project_tool', { tool: 'notes deck', topic: 'fog' });
  assert.ok(!run.error, run.text);
  const tid = /\[\[(task_[0-9a-f]{10})\]\]/.exec(run.text)![1];
  assert.match(tasks.getTask(tid)!.title, /fog/);
  const ls = await b('list_project_tools', {});
  assert.ok(ls.text.includes(`Last run: [[${tid}]]`), ls.text);
  for (const tool of ['Bench walk', 'Notes deck']) {
    const rm = await dir('set_project_tool', { tool, remove: true });
    assert.ok(!rm.error, rm.text);
  }
  assert.match((await b('list_project_tools', {})).text, /no tools yet/);
});

test('find kind tool, ranked and by words', async () => {
  const { project } = setup();
  const t = ok(pt.createProjectTool(project.id, { ...BENCH, name: 'Quuxly profiler', purpose: 'Profiles the glimmer shader.' }, pt.USER_WHO));
  for (const ranked of [false, true]) {
    setRankedSearchOn(() => ranked);
    if (ranked) {
      const { buildStep } = await import('./searchindex.ts');
      while (buildStep()) {}
    }
    for (const q of ['quuxly', 'glimmer shader', 'rendering speed']) {
      const hits = findInProject(project.id, q, 'tool');
      assert.ok(hits.some((h) => h.kind === 'tool' && h.ref === `[[${t.id}]]`), `${ranked ? 'ranked' : 'words'} ${q}: ${JSON.stringify(hits)}`);
    }
  }
});

test("a builder's brief lists the tools matching its task; the director's prompt lists them all", () => {
  const { project, director, builder, task, structure } = setup();
  const bench = ok(pt.createProjectTool(project.id, BENCH, pt.USER_WHO));
  ok(pt.createProjectTool(project.id, { name: 'Notes deck', purpose: 'Turns notes into slides.', when_to_use: 'When presenting a design.', steps: '- Render slides' }, pt.USER_WHO));
  db.run('UPDATE tasks SET description = ? WHERE id = ?', 'The shadow pass may slow rendering: check the frame times on the benchmark scene.', task.id);
  const brief = workerBrief(tasks.getTask(task.id)!);
  assert.match(brief, /Project tools that match this task/);
  assert.ok(brief.includes(`- Bench walk [[${bench.id}]]: When a change may affect rendering speed.`), brief);
  assert.ok(!brief.includes('Notes deck'), 'a tool the task does not match is left out');
  assert.match(brief, /register it with set_project_tool/);
  db.run('UPDATE tasks SET description = ? WHERE id = ?', 'Unrelated.', task.id);
  db.run("UPDATE tasks SET title = 'Fix the login' WHERE id = ?", task.id);
  assert.match(workerBrief(tasks.getTask(task.id)!), /Project tools: none match this task/);

  const root = structure.roles.find((r) => r.id === structure.root)!;
  const prompt = buildSystemPrompt(project, structure, root, director, undefined);
  assert.match(prompt, /# Project tools/);
  assert.ok(prompt.includes(`- Bench walk [[${bench.id}]]: When a change may affect rendering speed.`));
  assert.match(prompt, /- Notes deck \[\[tool_/);
  assert.match(prompt, /When you present work to the user and a tool fits/);
  const bp = buildSystemPrompt(project, structure, structure.roles.find((r) => r.id === builder.role_id)!, builder, director);
  assert.ok(!bp.includes('# Project tools'));
});

test('a director role on the instructions from before project tools moves to the current ones', () => {
  const s = defaultStructure();
  const root = s.roles.find((r) => r.id === s.root)!;
  const current = root.prompt;
  root.prompt = unreview(current).replace(/- Keep the project's tools[^\n]*\n/, '');
  assert.notEqual(root.prompt, current);
  assert.ok(migrateRolePrompts(s));
  assert.equal(s.roles.find((r) => r.id === s.root)!.prompt, current);
  // From before the glossary too (neither rule).
  root.prompt = unreview(current).replace(/- Keep the project's tools[^\n]*\n/, '').replace(/- Keep the glossary[^\n]*\n/, '');
  assert.ok(migrateRolePrompts(s));
  assert.equal(s.roles.find((r) => r.id === s.root)!.prompt, current);
});
