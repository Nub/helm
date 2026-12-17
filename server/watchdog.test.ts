import { SCRATCH } from './testenv.ts';
// The watchdog (watchdog.ts): an idle Active task with nothing pending wakes its driver after 3 minutes, then the
// director, then is marked Stalled with one request; busy or waiting tasks are left alone; an agent ending a turn
// waiting on the user without a request is re-prompted, and Helm files the request if the next turn still has none.
// `node --test server/watchdog.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
await import('./commands.ts');
const wd = await import('./watchdog.ts');
const { addEvent } = await import('./store.ts');
const { answerInbox } = await import('./answers.ts');
const { checkLine } = await import('./progress.ts');
const haiku = await import('./haiku.ts');

// Haiku stand-in: a tool call with no result whose input is a build is a long command; anything else is stuck.
haiku.setHaikuStandIn((kind, prompt) => {
  assert.equal(kind, wd.SILENCE_KIND);
  const open = /no result yet among these: (\d+)/.exec(prompt)?.[1] !== '0';
  const long = open && /tool call Bash: .*cargo build/.test(prompt);
  return { verdict: long ? 'long_command' : 'stuck', confidence: 0.9, reason: long ? 'cargo build still running' : 'nothing explains it' };
});

const sent: { to: string; text: string }[] = [];
const pokes: { to: string; note: string; restart: boolean }[] = [];
wd.setWatchdogHooks({ send: async (to, text) => void sent.push({ to, text }), poke: async (to, note, restart) => void pokes.push({ to, note, restart }) });

const MIN = 60_000;
db.freezeClock();
const USER = { author: 'user' as const, name: 'You' };

function setup(driver: 'builder' | 'director' = 'builder') {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'wd', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder A', 'Build it.');
  const task = tasks.createTask(id, { title: 'Make the thing', state: 'active', origin: 'user' }, USER);
  const drv = driver === 'builder' ? builder : director;
  db.run('UPDATE tasks SET driver_agent_id = ? WHERE id = ?', drv.id, task.id);
  if (driver === 'builder') db.run("UPDATE agents SET task_id = ?, status = 'idle' WHERE id = ?", task.id, builder.id);
  else db.run("UPDATE agents SET status = 'closed' WHERE id = ?", builder.id);
  db.run("UPDATE agents SET status = 'idle' WHERE id = ?", director.id);
  addEvent(db.get('SELECT * FROM agents WHERE id = ?', drv.id)!, 'result', { ok: true, text: 'Turn done.' });
  sent.length = 0;
  return { project, director, builder, drv, task: tasks.getTask(task.id)!, t0: db.now() };
}
const at = (t0: number, ms: number) => db.advanceClock(t0 + ms - db.now());
const watchAt = async (p: any, t0: number, ms: number) => {
  at(t0, ms);
  await wd.watchProject(p.id);
};
const requests = (taskId: string) => db.all("SELECT * FROM inbox WHERE task_id = ? AND kind = 'question' AND status IN ('open', 'held')", taskId);
const notesTo = (id: string) => sent.filter((s) => s.to === id && s.text.includes('kind="watchdog"'));

test('an idle builder with no request: woken at 3 min, then the director told, then Stalled with one request', async () => {
  const { project, director, builder, task, t0 } = setup();
  await watchAt(project, t0, 1 * MIN);
  await watchAt(project, t0, 2 * MIN);
  assert.equal(sent.length, 0, 'not before 3 minutes');
  await watchAt(project, t0, 3 * MIN);
  assert.equal(notesTo(builder.id).length, 1, 'woken at 3 min');
  assert.match(notesTo(builder.id)[0].text, /idle and nothing is waiting: continue, finish with complete_task, or ask the user \(ask_user\)/);
  for (const m of [4, 5]) await watchAt(project, t0, m * MIN);
  assert.equal(notesTo(director.id).length, 0);
  await watchAt(project, t0, 6 * MIN);
  assert.equal(notesTo(director.id).length, 1, 'the director told after the second idle spell');
  assert.match(notesTo(director.id)[0].text, /Last status: .*\nLast message: /);
  for (const m of [7, 8]) await watchAt(project, t0, m * MIN);
  assert.equal(requests(task.id).length, 0);
  await watchAt(project, t0, 9 * MIN);
  const reqs = requests(task.id);
  assert.equal(reqs.length, 1, 'one request at the third spell');
  assert.equal(reqs[0].title, 'Make the thing stalled');
  assert.deepEqual(JSON.parse(reqs[0].options).map((o: any) => o.label), ['Resume', 'Drop']);
  assert.equal(checkLine(tasks.getTask(task.id)!), 'Stalled: idle with nothing pending');
  for (const m of [12, 15, 30]) await watchAt(project, t0, m * MIN);
  assert.equal(db.all("SELECT 1 FROM inbox WHERE task_id = ? AND kind = 'question'", task.id).length, 1, 'never a second request');
  assert.equal(notesTo(builder.id).length, 1);
  // Resume clears the mark and wakes the driver; the count starts again.
  await answerInbox(reqs[0].id, { choice: 'Resume' });
  assert.equal(checkLine(tasks.getTask(task.id)!), null);
  assert.equal(notesTo(builder.id).length, 2);
  assert.match(notesTo(builder.id)[1].text, /The user resumed/);
  // The idle time was counted.
  const w = db.get('SELECT * FROM task_watch WHERE task_id = ?', task.id)!;
  assert.ok(w.idle_ms >= 8 * MIN && w.idle_ms <= 11 * MIN, 'idle until the request (counted by look)');
  assert.ok(w.waiting_ms >= 3 * MIN, 'then waiting on it');
});

test('Drop on the Stalled request drops the task', async () => {
  const { project, task, t0 } = setup();
  for (const m of [1, 3, 6, 9]) await watchAt(project, t0, m * MIN);
  await answerInbox(requests(task.id)[0].id, { choice: 'Drop' });
  assert.equal(tasks.getTask(task.id)!.state, 'dropped');
});

test('a busy agent (a background command running) is never woken; its time counts as busy', async () => {
  const { project, builder, task, t0 } = setup();
  db.run("INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, task_id, command, background, started_at) VALUES (?,?,?,?,?,?,1,?)", 'cmd1', project.id, builder.id, builder.id, task.id, 'npm run build', db.now());
  for (let m = 1; m <= 20; m++) await watchAt(project, t0, m * MIN);
  assert.equal(sent.length, 0);
  const w = db.get('SELECT * FROM task_watch WHERE task_id = ?', task.id)!;
  assert.equal(w.strikes, 0);
  assert.equal(w.busy_ms, 19 * MIN);
  // It ends: the idle spell starts then, not at the builder's last event.
  db.run('UPDATE running_commands SET ended_at = ? WHERE id = ?', db.now(), 'cmd1');
  for (const m of [21, 22]) await watchAt(project, t0, m * MIN);
  assert.equal(sent.length, 0);
  await watchAt(project, t0, 23 * MIN);
  assert.equal(notesTo(builder.id).length, 1);
});

test('mid-turn or waiting on a request is not idle', async () => {
  const { project, builder, task, t0 } = setup();
  db.run("UPDATE agents SET status = 'working' WHERE id = ?", builder.id);
  for (let m = 1; m <= 6; m++) await watchAt(project, t0, m * MIN);
  db.run("UPDATE agents SET status = 'idle' WHERE id = ?", builder.id);
  db.run("INSERT INTO inbox (id, project_id, agent_id, kind, title, body, options, payload, importance, blocking, created_at, task_id, status) VALUES ('in_wd1', ?, ?, 'question', 'Which one?', '', '[]', '{}', 3, 0, ?, ?, 'open')", project.id, builder.id, db.now(), task.id);
  for (let m = 7; m <= 20; m++) await watchAt(project, t0, m * MIN);
  assert.equal(sent.length, 0);
  assert.equal(db.get('SELECT waiting_ms FROM task_watch WHERE task_id = ?', task.id)!.waiting_ms, 13 * MIN);
});

test('movement after a wake clears the count', async () => {
  const { project, director, builder, task, t0 } = setup();
  for (const m of [1, 3]) await watchAt(project, t0, m * MIN);
  assert.equal(notesTo(builder.id).length, 1);
  at(t0, 4 * MIN);
  addEvent(builder, 'tool', { id: 'e1', name: 'Edit', summary: 'server/x.ts' });
  for (const m of [5, 6]) await watchAt(project, t0, m * MIN);
  assert.equal(notesTo(builder.id).length, 1, 'the spell starts again at the edit');
  await watchAt(project, t0, 7 * MIN);
  assert.equal(notesTo(director.id).length, 0, 'it moved: a wake again, not the director');
  assert.equal(notesTo(builder.id).length, 2);
});

test('a task the director drives gets the same check', async () => {
  const { project, director, t0 } = setup('director');
  for (const m of [1, 3]) await watchAt(project, t0, m * MIN);
  assert.equal(notesTo(director.id).length, 1);
  await watchAt(project, t0, 6 * MIN);
  assert.equal(notesTo(director.id).length, 2);
});

test('waiting phrases', () => {
  for (const s of [
    'Both versions are built. Waiting for you to pick one.',
    'Tell me which layout you prefer.',
    'Let me know which one to keep.',
    'Which one should I keep, A or B?',
    'Your call on the colour.',
    'Once you approve it, I will merge.',
    'Should I merge it now?',
  ]) assert.ok(wd.waitingSentence(s), s);
  for (const s of ['Merged and done. Tests pass.', 'Nothing is needed from you.', 'Is the cache warm? Yes, after the first run.', 'Done; no input needed from the user.', 'Waiting for gpu-box to free up (Helm will tell me).', 'Queued until the host is free; Helm will tell me.', 'Waiting for the build slot on box2 to free up.']) assert.equal(wd.waitingSentence(s), null, s);
});

/** One finished turn of an agent: its inbound message and its result, as runtime.ts records them. */
function turn(agent: any, inbound: string, result: string) {
  addEvent(agent, 'inbound', { text: inbound, from: 'Helm' });
  return addEvent(agent, 'result', { ok: true, text: result });
}

test('an agent ending "waiting for you to pick" with no request is re-prompted; if the next turn ends without one, Helm files it', () => {
  const { builder, task } = setup();
  const text = 'I built two layouts on the branch. Waiting for you to pick one.';
  const note = wd.waitingTurn(builder, text, turn(builder, 'Start.', text));
  assert.ok(note && note.startsWith(wd.WAIT_TAG), 're-prompted');
  assert.match(note!, /Waiting for you to pick one/);
  assert.match(note!, new RegExp(`ask_user \\(task: ${task.id}\\)`));
  assert.equal(requests(task.id).length, 0);
  // The next turn ends still without a request: Helm files it, on the task, marked filed by Helm.
  const after = wd.waitingTurn(builder, 'Okay.', turn(builder, note!, 'Okay.'));
  assert.equal(after, null);
  const reqs = requests(task.id);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].title, 'Waiting for you to pick one.');
  assert.equal(JSON.parse(reqs[0].payload).filed_by_helm, true);
  assert.match(reqs[0].body, /^Filed by Helm: Builder A ended its turn waiting on you/);
});

test('the re-prompt answered with a request, or "nothing needed", files nothing; a request already open means no re-prompt', () => {
  const { project, builder, task } = setup();
  const text = 'Tell me which one to keep.';
  const note = wd.waitingTurn(builder, text, turn(builder, 'Start.', text))!;
  assert.ok(note);
  db.run("INSERT INTO inbox (id, project_id, agent_id, kind, title, body, options, payload, importance, blocking, created_at, task_id, status) VALUES ('in_wd2', ?, ?, 'question', 'Which one?', '', '[]', '{}', 3, 0, ?, ?, 'open')", project.id, builder.id, db.now(), task.id);
  assert.equal(wd.waitingTurn(builder, 'Filed it.', turn(builder, note, 'Filed it.')), null);
  assert.equal(requests(task.id).length, 1, 'only its own request');
  assert.equal(wd.waitingTurn(builder, 'Let me know which one.', turn(builder, 'More.', 'Let me know which one.')), null, 'a request is open');

  const b = setup();
  const n2 = wd.waitingTurn(b.builder, text, turn(b.builder, 'Start.', text))!;
  assert.equal(wd.waitingTurn(b.builder, 'Nothing is needed from the user; carrying on.', turn(b.builder, n2, 'Nothing is needed from the user; carrying on.')), null);
  assert.equal(requests(b.task.id).length, 0);
});

test('a plain finished turn is not re-prompted', () => {
  const { builder } = setup();
  assert.equal(wd.waitingTurn(builder, 'Merged; the check passes.', turn(builder, 'Start.', 'Merged; the check passes.')), null);
});

const ask = (p: any, taskId: string, kind = 'question', payload = '{}') =>
  db.run("INSERT INTO inbox (id, project_id, agent_id, kind, title, body, options, payload, importance, blocking, created_at, task_id, status) VALUES (?, ?, NULL, ?, 'x', '', '[]', ?, 3, 0, ?, ?, 'open')", db.newId('in'), p.id, kind, payload, db.now(), taskId);

test('never idle: a request of any kind on it, an open blocker, or the director asking the user in its thread', async () => {
  // A request of another kind (a Spec edit card's to-do, say).
  const a = setup();
  ask(a.project, a.task.id, 'spec_card');
  for (let m = 1; m <= 12; m++) await watchAt(a.project, a.t0, m * MIN);
  assert.equal(sent.length, 0, 'any open request');
  // An open blocker.
  const b = setup();
  const up = tasks.createTask(b.project.id, { title: 'Upstream', state: 'scheduled', origin: 'user' }, USER);
  db.run('INSERT INTO task_waits (task_id, waits_for, created_at) VALUES (?,?,?)', b.task.id, up.id, db.now());
  for (let m = 1; m <= 12; m++) await watchAt(b.project, b.t0, m * MIN);
  assert.equal(sent.length, 0, 'an open blocker');
  db.run("UPDATE tasks SET state = 'done' WHERE id = ?", up.id);
  for (let m = 13; m <= 16; m++) await watchAt(b.project, b.t0, m * MIN);
  assert.equal(notesTo(b.builder.id).length, 1, 'idle once the blocker is done');
  // The director's own task, its last post a question to the user.
  const c = setup('director');
  tasks.addTaskMessage(c.task, { author: 'director', name: 'Director', id: c.director.id }, 'Two ways to do this. Which one should I take?');
  for (let m = 1; m <= 12; m++) await watchAt(c.project, c.t0, m * MIN);
  assert.equal(notesTo(c.director.id).length, 0, 'waiting on the user in its thread');
});

test('one Stalled request per project lists every stalled task, and is replaced as the list changes', async () => {
  const { project, task, t0 } = setup();
  const two = tasks.createTask(project.id, { title: 'Second thing', state: 'active', origin: 'user' }, USER);
  const b2 = runtime.createAgent(project, runtime.rootAgent(project), structure.defaultStructure().roles.find((r) => r.id === 'builder')!, 'Builder B', 'Build it.');
  db.run('UPDATE tasks SET driver_agent_id = ? WHERE id = ?', b2.id, two.id);
  db.run("UPDATE agents SET task_id = ?, status = 'idle' WHERE id = ?", two.id, b2.id);
  for (const m of [1, 3, 6, 9]) await watchAt(project, t0, m * MIN);
  const stalls = () => db.all("SELECT * FROM inbox WHERE project_id = ? AND payload LIKE '%watchdog_stalls%' ORDER BY created_at, rowid", project.id);
  const open = () => stalls().filter((r) => r.status === 'open');
  assert.equal(stalls().length, 1, 'one request for both');
  assert.equal(open()[0].title, '2 tasks stalled');
  assert.deepEqual(JSON.parse(open()[0].options).map((o: any) => o.label).sort(), ['Drop: Make the thing', 'Drop: Second thing', 'Resume: Make the thing', 'Resume: Second thing']);
  for (const m of [12, 15, 20]) await watchAt(project, t0, m * MIN);
  assert.equal(stalls().length, 1, 'not filed again while nothing changes');
  // Resume one: the request is answered and a new one lists the other.
  await answerInbox(open()[0].id, { choice: 'Resume: Make the thing' });
  assert.equal(open().length, 1);
  assert.equal(open()[0].title, 'Second thing stalled');
  assert.equal(checkLine(tasks.getTask(task.id)!), null);
  // The other moves on its own: the request is withdrawn.
  at(t0, 21 * MIN);
  addEvent(b2, 'tool', { id: 'e2', name: 'Write', summary: 'a.ts' });
  await watchAt(project, t0, 22 * MIN);
  assert.equal(open().length, 0);
  assert.equal(stalls().at(-1)!.status, 'withdrawn');
});

test('a task stalling again within the day goes to the director, not the user', async () => {
  const { project, director, task, t0 } = setup();
  for (const m of [1, 3, 6, 9]) await watchAt(project, t0, m * MIN);
  await answerInbox(requests(task.id)[0].id, { choice: 'Resume' });
  sent.length = 0;
  for (const m of [10, 13, 16, 19]) await watchAt(project, t0, m * MIN);
  assert.equal(requests(task.id).length, 0, 'no second request today');
  assert.equal(checkLine(tasks.getTask(task.id)!), 'Stalled: idle with nothing pending');
  assert.ok(notesTo(director.id).some((n) => /stalled again/.test(n.text)));
});

test('a builder queued for a shared GPU is busy, not idle: never woken or stalled while it waits', async () => {
  const hosts = await import('./hosts.ts');
  const other = setup();
  const { project, builder, task, t0 } = setup();
  const box = hosts.createHost({ name: `wd-gpu-${project.id}`, ssh_target: 'user@192.0.2.9', purpose: '', notes: '', exclusive: 0 });
  hosts.setHostResources(box.id, [{ name: 'gpu', slots: 1 }]);
  hosts.attachHost(project.id, box.id);
  hosts.attachHost(other.project.id, box.id);
  db.run("UPDATE agents SET status = 'working' WHERE id = ?", other.builder.id);
  assert.ok('ok' in hosts.claimHost(other.builder.id, box.name, 'Render', false, { resource: 'gpu' }));
  const q = hosts.claimHost(builder.id, box.name, 'Train', false, { resource: 'gpu' });
  assert.ok('ok' in q && q.queued);
  sent.length = 0;
  for (const m of [3, 6, 9, 12]) await watchAt(project, t0, m * MIN);
  assert.equal(wd.activityOf(tasks.getTask(task.id)!), 'busy');
  assert.equal(notesTo(builder.id).length, 0, 'not woken');
  assert.equal(requests(task.id).length, 0, 'not stalled');
  hosts.releaseAgentClaims(other.builder.id);
  hosts.releaseAgentClaims(builder.id);
});

// ---------- hung mid-turn: poke once, then Stuck ----------

test('hung: a working agent silent 10 min with nothing in hand is hung; one with a running command is not', () => {
  const { builder, task, t0 } = setup();
  db.run("UPDATE agents SET status = 'working' WHERE id = ?", builder.id);
  const agents = () => db.all("SELECT * FROM agents WHERE id = ?", builder.id);
  at(t0, 9 * MIN);
  assert.equal(wd.hungAgent(agents()), null, 'not before 10 min');
  at(t0, 10 * MIN);
  assert.equal(wd.hungAgent(agents())?.agent.id, builder.id);
  assert.equal(wd.hungAgent(agents())?.since, t0);
  db.run("INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, task_id, command, background, started_at) VALUES (?,?,?,?,?,?,0,?)", 'cmd_hung', builder.project_id, builder.id, builder.id, task.id, 'npm test', db.now());
  assert.equal(wd.hungAgent(agents()), null, 'a running command explains the silence');
  db.run('UPDATE running_commands SET ended_at = ? WHERE id = ?', db.now(), 'cmd_hung');
  db.run("UPDATE agents SET status = 'idle' WHERE id = ?", builder.id);
  assert.equal(wd.hungAgent(agents()), null, 'between turns is the idle watchdog\'s');
});

test('hungStep: poke once, then Stuck; progress clears', () => {
  assert.equal(wd.hungStep({ hung_at: null, stuck_at: null }, false, false), null);
  assert.equal(wd.hungStep({ hung_at: null, stuck_at: null }, true, false), 'poke');
  assert.equal(wd.hungStep({ hung_at: 1, stuck_at: null }, false, false), null, 'waits to see after the poke');
  assert.equal(wd.hungStep({ hung_at: 1, stuck_at: null }, true, false), 'stuck');
  assert.equal(wd.hungStep({ hung_at: 1, stuck_at: 2 }, true, false), null);
  assert.equal(wd.hungStep({ hung_at: 1, stuck_at: 2 }, true, true), 'clear');
  assert.equal(wd.hungStep({ hung_at: 1, stuck_at: 2 }, false, false), 'clear', 'no longer mid-turn');
});

test('a hung builder is poked once, then marked Stuck with one Poke / Restart / Drop request; Poke pokes again', async () => {
  const { project, builder, task, t0 } = setup();
  pokes.length = 0;
  db.run("UPDATE agents SET status = 'working' WHERE id = ?", builder.id);
  for (let m = 1; m <= 9; m++) await watchAt(project, t0, m * MIN);
  assert.equal(pokes.length, 0);
  await watchAt(project, t0, 10 * MIN);
  assert.equal(pokes.length, 1, 'auto-poked at 10 min');
  assert.equal(pokes[0].to, builder.id);
  assert.equal(pokes[0].restart, false);
  assert.match(pokes[0].note, /mid-turn with no new output for 10 min/);
  assert.ok(db.get("SELECT 1 AS x FROM task_messages WHERE task_id = ? AND body LIKE '%Helm poked it%'", task.id), 'in the thread');
  // The stand-in poke leaves it silent (the real one adds events): no second poke, Stuck 10 min on.
  addEvent(db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, 'inbound', { from: { kind: 'system', name: 'Helm' }, text: pokes[0].note });
  for (let m = 11; m <= 19; m++) await watchAt(project, t0, m * MIN);
  assert.equal(pokes.length, 1, 'poked once');
  assert.equal(requests(task.id).length, 0);
  await watchAt(project, t0, 20 * MIN);
  const view = tasks.taskView(tasks.getTask(task.id)!);
  assert.equal(view.stuck_since, t0, 'Stuck, silent since its last event before the poke');
  const reqs = requests(task.id);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].title, 'Make the thing stuck');
  assert.deepEqual(JSON.parse(reqs[0].options).map((o: any) => o.label), ['Poke', 'Restart', 'Drop']);
  for (const m of [21, 25]) await watchAt(project, t0, m * MIN);
  assert.equal(pokes.length, 1, 'no more auto-pokes once Stuck');
  assert.equal(db.all("SELECT 1 FROM inbox WHERE task_id = ? AND kind = 'question'", task.id).length, 1, 'never a second request');
  // The user pokes from the request: the agent is poked, the Stuck mark goes, the request is settled.
  await answerInbox(reqs[0].id, { choice: 'Poke' });
  assert.equal(pokes.length, 2);
  assert.equal(pokes[1].to, builder.id);
  assert.match(pokes[1].note, /The user poked you/);
  assert.equal(tasks.taskView(tasks.getTask(task.id)!).stuck_since, null);
  // It moves: a tool call clears the marks.
  at(t0, 25.5 * MIN);
  addEvent(db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, 'tool', { id: 't1', name: 'Read', summary: 'a.ts' });
  await watchAt(project, t0, 26 * MIN);
  assert.equal(db.get('SELECT hung_at FROM task_watch WHERE task_id = ?', task.id)!.hung_at, null);
});

test('the Poke button: pokeTask on an Active task pokes its driver; Restart asks for a restart', async () => {
  const { task, builder } = setup();
  pokes.length = 0;
  assert.equal(await wd.pokeTask(task), null);
  assert.equal(pokes.length, 1);
  assert.equal(pokes[0].to, builder.id);
  assert.equal(await wd.pokeTask(task, true), null);
  assert.equal(pokes[1].restart, true);
  assert.match(pokes[1].note, /restarted your process/);
  db.run("UPDATE tasks SET state = 'paused' WHERE id = ?", task.id);
  assert.match(String(await wd.pokeTask(tasks.getTask(task.id)!)), /Only an Active task/);
});

test('an idle builder with open worklist items: Helm wakes it twice (5 min apart, next item named), then the director once, then Stalled', async () => {
  const { project, director, builder, task, t0 } = setup();
  db.run("INSERT INTO checklist (agent_id, task_id, text, state, sort, updated_at) VALUES (?,?,'Write the code','done',0,?), (?,?,'Run the check','todo',1,?)", builder.id, task.id, db.now(), builder.id, task.id, db.now());
  const turn = (ms: number) => {
    at(t0, ms);
    addEvent(db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, 'result', { ok: true, text: 'Turn done.' });
  };
  await watchAt(project, t0, 1 * MIN);
  assert.equal(notesTo(builder.id).length, 1, 'woken on the next look, not after 3 min');
  assert.match(notesTo(builder.id)[0].text, /Next on your worklist: "Run the check"/);
  turn(2.5 * MIN);
  for (const m of [3, 4, 5]) await watchAt(project, t0, m * MIN);
  assert.equal(notesTo(builder.id).length, 1, 'not again within 5 minutes');
  await watchAt(project, t0, 6 * MIN);
  assert.equal(notesTo(builder.id).length, 2, 'the second wake');
  assert.equal(notesTo(director.id).length, 0, 'no director turn for the first two');
  turn(7 * MIN);
  for (const m of [8, 9]) await watchAt(project, t0, m * MIN);
  assert.equal(sent.length, 2);
  await watchAt(project, t0, 10 * MIN);
  assert.equal(notesTo(builder.id).length, 2, 'never a third wake');
  assert.equal(notesTo(director.id).length, 1, 'then the director is told once');
  for (const m of [11, 12]) await watchAt(project, t0, m * MIN);
  assert.equal(requests(task.id).length, 0);
  await watchAt(project, t0, 13 * MIN);
  assert.equal(requests(task.id).length, 1, 'then Stalled');
  assert.equal(notesTo(director.id).length, 1);
});

test('an idle builder with open items but a request open is not woken', async () => {
  const { project, builder, task, t0 } = setup();
  db.run("INSERT INTO checklist (agent_id, task_id, text, state, sort, updated_at) VALUES (?,?,'Run the check','todo',0,?)", builder.id, task.id, db.now());
  db.run("INSERT INTO inbox (id, project_id, agent_id, kind, title, body, options, payload, importance, blocking, created_at, task_id, status) VALUES ('in_wd_n1', ?, ?, 'question', 'Which one?', '', '[]', '{}', 3, 0, ?, ?, 'open')", project.id, builder.id, db.now(), task.id);
  for (let m = 1; m <= 10; m++) await watchAt(project, t0, m * MIN);
  assert.equal(sent.length, 0);
});

test('Haiku: a builder silent in a long cargo build is not poked; one silent with nothing running is; verdicts get outcomes', async () => {
  const a = setup();
  const b = setup();
  pokes.length = 0;
  wd.resetSilenceMemo();
  const get = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
  db.run("UPDATE agents SET status = 'working' WHERE id IN (?, ?)", a.builder.id, b.builder.id);
  // A: a foreground cargo build Helm does not track (no running_commands row), no result yet.
  addEvent(get(a.builder.id), 'tool', { id: 'tb', name: 'Bash', summary: 'cargo build', input: JSON.stringify({ command: 'cargo build --release' }) });
  // B: its last call returned, then nothing.
  addEvent(get(b.builder.id), 'tool', { id: 'tr', name: 'Read', summary: 'a.rs', input: '{"file_path":"a.rs"}' });
  addEvent(get(b.builder.id), 'tool_result', { id: 'tr', error: false, text: 'fn main() {}' });
  await watchAt(a.project, a.t0, 10 * MIN);
  await watchAt(b.project, b.t0, 10 * MIN);
  assert.deepEqual(pokes.map((p) => p.to), [b.builder.id], 'only the one with nothing running is poked');
  assert.ok(db.get("SELECT 1 AS x FROM task_messages WHERE task_id = ? AND body LIKE '%waiting on a long command%not poked%'", a.task.id), 'said in its thread');
  const mine = "kind = '" + wd.SILENCE_KIND + "' AND (subject_id LIKE '" + a.builder.id + "%' OR subject_id LIKE '" + b.builder.id + "%')";
  const rows = db.all(`SELECT * FROM haiku_decisions WHERE ${mine} ORDER BY id`);
  assert.deepEqual(rows.map((r) => r.verdict), ['long_command', 'stuck']);
  // Still building at 15 min: the verdict is remembered, not asked again; at 20 min it is asked again, still not poked.
  await watchAt(a.project, a.t0, 15 * MIN);
  assert.equal(db.all(`SELECT 1 FROM haiku_decisions WHERE ${mine}`).length, 2);
  await watchAt(a.project, a.t0, 21 * MIN);
  assert.equal(db.all(`SELECT 1 FROM haiku_decisions WHERE ${mine}`).length, 3);
  assert.equal(pokes.length, 1);
  // The build ends and it moves on: the excuse stood.
  at(a.t0, 22 * MIN);
  addEvent(get(a.builder.id), 'tool_result', { id: 'tb', error: false, text: 'Finished release' });
  await watchAt(a.project, a.t0, 23 * MIN);
  assert.equal(db.get(`SELECT outcome FROM haiku_decisions WHERE ${mine} AND verdict = 'long_command' ORDER BY id DESC LIMIT 1`)!.outcome, 'agreed');
  assert.equal(pokes.length, 1);
  db.run("UPDATE agents SET status = 'idle' WHERE id IN (?, ?)", a.builder.id, b.builder.id);
});

test('Haiku off: a silent builder is poked as before, with no Haiku call', async () => {
  const { project, builder, t0 } = setup();
  const { setSetting } = await import('./settings.ts');
  setSetting(project.id, 'haiku_checks', false);
  pokes.length = 0;
  wd.resetSilenceMemo();
  const n = db.all('SELECT 1 FROM haiku_decisions').length;
  db.run("UPDATE agents SET status = 'working' WHERE id = ?", builder.id);
  addEvent(db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, 'tool', { id: 'tc', name: 'Bash', summary: 'cargo build', input: '{"command":"cargo build"}' });
  await watchAt(project, t0, 10 * MIN);
  assert.equal(pokes.length, 1);
  assert.equal(db.all('SELECT 1 FROM haiku_decisions').length, n);
  db.run("UPDATE agents SET status = 'idle' WHERE id = ?", builder.id);
});
