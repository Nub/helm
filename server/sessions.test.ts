import { SCRATCH } from './testenv.ts';
// Sessions and away periods (sessions.ts): Helm writes its own record of each period and wakes nobody for it; the
// away nudge comes only when something changed since the last one. `node --test server/sessions.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.HELM_SESSION_IDLE_SECONDS = '';
const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const S = await import('./sessions.ts');
const T = await import('./tasks.ts');
await import('./commands.ts'); // running_commands

const MIN = 60_000;
const DIRECTOR = { author: 'director' as const, name: 'Director' };
db.freezeClock();
const notes: { project: string; text: string }[] = [];
S.setSessionNotifier((project, text) => {
  notes.push({ project, text });
});
const notesFor = (p: string) => notes.filter((n) => n.project === p).map((n) => n.text);

function project() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, structure, created_at, updated_at, sessions_backfilled) VALUES (?,?,?,?,?,?,1)', id, 'ses', SCRATCH, JSON.stringify(defaultStructure()), db.now(), db.now());
  db.run("INSERT INTO agents (id, project_id, role_id, name, model, status, created_at, updated_at) VALUES (?, ?, 'director', 'Director', 'x', 'idle', ?, ?)", db.newId('ag'), id, db.now(), db.now());
  return id;
}
/** A task the director finished alone, and one it started, while the user was away. */
function workAlone(p: string) {
  const done = T.createTask(p, { title: 'Done alone', state: 'scheduled', origin: 'director' }, DIRECTOR);
  T.setTaskState(T.getTask(done.id)!, 'active', DIRECTOR);
  db.advanceClock(10 * MIN);
  T.setTaskState(T.getTask(done.id)!, 'done', DIRECTOR);
  const going = T.createTask(p, { title: 'Still going', state: 'scheduled', origin: 'director' }, DIRECTOR);
  T.setTaskState(T.getTask(going.id)!, 'active', DIRECTOR);
  const asks = db.newId('in');
  db.run("INSERT INTO inbox (id, project_id, agent_id, task_id, kind, title, created_at, status) VALUES (?,?,NULL,?,'question','Which way?',?,'open')", asks, p, going.id, db.now());
  return { done, going };
}

test('the user returning wakes nobody; Helm stores its away record and lists it', () => {
  const p = project();
  S.recordOwnerActivity(p);
  db.advanceClock(MIN);
  S.recordOwnerActivity(p);
  S.stepAway(p);
  db.advanceClock(5 * MIN);
  const { done, going } = workAlone(p);
  db.advanceClock(30 * MIN);
  S.recordOwnerActivity(p);
  assert.deepEqual(notesFor(p), [], 'no director turn for stepping away or coming back');
  const away = S.listPeriods(p).find((x) => x.kind === 'away')!;
  assert.equal(away.summary_by, 'helm');
  assert.match(away.summary, new RegExp(`Finished: \\[\\[${done.id}\\]\\]`));
  assert.match(away.summary, new RegExp(`Started: \\[\\[${going.id}\\]\\]`));
  assert.match(away.summary, new RegExp(`Waiting on you: \\[\\[${going.id}\\]\\]`));
  assert.doesNotMatch(away.summary, new RegExp(`Started: [^\\n]*${done.id}`), 'a finished task is not listed as started too');
});

test('an empty away period gets the plain quiet line', () => {
  const p = project();
  S.recordOwnerActivity(p);
  S.stepAway(p);
  db.advanceClock(60 * MIN);
  S.recordOwnerActivity(p);
  const away = S.listPeriods(p).find((x) => x.kind === 'away')!;
  assert.equal(away.summary_by, 'auto');
  assert.match(away.summary, /Quiet/);
  assert.deepEqual(notesFor(p), []);
});

test('a session ending by idleness wakes nobody and records it', () => {
  const p = project();
  S.recordOwnerActivity(p);
  const t = T.createTask(p, { title: 'Built in session', state: 'scheduled', origin: 'user' }, T.USER);
  T.setTaskState(T.getTask(t.id)!, 'active', DIRECTOR);
  db.advanceClock(MIN);
  S.recordOwnerActivity(p);
  db.advanceClock(S.DEFAULT_IDLE_MINUTES * MIN + MIN);
  S.sessionTick();
  assert.equal(S.presence(p).state, 'away');
  // Other timer notes (a stalled Active task, taskwatch.ts) may come; none about the session.
  assert.deepEqual(notesFor(p).filter((n) => /session .*ended|stepping away|summarize_session/.test(n)), [], 'no end-of-session note');
  const s = S.listPeriods(p).find((x) => x.kind === 'session')!;
  assert.equal(s.summary_by, 'helm');
  assert.match(s.summary, /^- .+\.\n- Started: /);
  assert.match(s.summary, new RegExp(`Started: \\[\\[${t.id}\\]\\]`));
});

test('the director adds to the record; a second addition replaces the first', () => {
  const p = project();
  S.recordOwnerActivity(p);
  S.stepAway(p);
  db.advanceClock(5 * MIN);
  const { done } = workAlone(p);
  db.advanceClock(30 * MIN);
  S.recordOwnerActivity(p);
  assert.match(S.writeSummary(p, 'away', 'The flaky test was the clock.'), /Saved/);
  assert.match(S.writeSummary(p, 'away', 'The flaky test was the clock, fixed.'), /Saved/);
  const away = S.listPeriods(p).find((x) => x.kind === 'away')!;
  assert.equal(away.summary_by, 'director');
  assert.match(away.summary, new RegExp(`Finished: \\[\\[${done.id}\\]\\]`), 'the record stays');
  assert.match(away.summary, /\n\nThe flaky test was the clock, fixed\.$/);
  assert.doesNotMatch(away.summary, /clock\.\n/, 'the first addition is gone');
});

test('the away nudge fires once, then only after something changed', () => {
  const p = project();
  const dir = db.get('SELECT id FROM agents WHERE project_id = ?', p)!.id;
  S.recordOwnerActivity(p);
  const a = T.createTask(p, { title: 'Queued A', state: 'scheduled', origin: 'user' }, T.USER);
  db.advanceClock(MIN);
  S.stepAway(p);
  const nudges = () => notesFor(p).filter((n) => n.includes('still away and nothing is running'));
  const tick = () => {
    db.advanceClock(S.AWAY_NUDGE_MS + MIN);
    S.sessionTick();
  };
  tick();
  assert.equal(nudges().length, 1, 'the first nudge of an away period');
  tick();
  tick();
  assert.equal(nudges().length, 1, 'nothing changed: no second nudge');

  // A request answered.
  const q = db.newId('in');
  db.run("INSERT INTO inbox (id, project_id, agent_id, task_id, kind, title, created_at, status) VALUES (?,?,?,?,'question','Which way?',?,'open')", q, p, dir, a.id, db.now());
  db.advanceClock(MIN);
  db.run("UPDATE inbox SET status = 'answered', answer = 'Left', answered_at = ? WHERE id = ?", db.now(), q);
  tick();
  assert.equal(nudges().length, 2, 'a request was answered');
  tick();
  assert.equal(nudges().length, 2);

  // A new startable task.
  db.advanceClock(MIN);
  T.createTask(p, { title: 'Queued B', state: 'scheduled', origin: 'user' }, T.USER);
  tick();
  assert.equal(nudges().length, 3, 'a new task');

  // A task finished.
  db.advanceClock(MIN);
  T.setTaskState(T.getTask(a.id)!, 'active', DIRECTOR);
  T.setTaskState(T.getTask(a.id)!, 'done', DIRECTOR);
  tick();
  assert.equal(nudges().length, 4, 'a task finished');
  tick();
  assert.equal(nudges().length, 4);
});

test('the away nudge is not sent again with nothing changed, across away periods, nor while a command runs', () => {
  const p = project();
  S.recordOwnerActivity(p);
  const a = T.createTask(p, { title: 'Queued A', state: 'scheduled', origin: 'user' }, T.USER);
  db.advanceClock(MIN);
  S.stepAway(p);
  const nudges = () => notesFor(p).filter((n) => n.includes('still away and nothing is running'));
  const tick = () => {
    db.advanceClock(S.AWAY_NUDGE_MS + MIN);
    S.sessionTick();
  };
  tick();
  assert.equal(nudges().length, 1);
  // The user looks in and leaves again: a new away period, the same state.
  S.recordOwnerActivity(p);
  db.advanceClock(MIN);
  S.stepAway(p);
  tick();
  tick();
  assert.equal(nudges().length, 1, 'a new away period alone is no change');
  // The director's own moves (a task going active, then paused) are no change either.
  T.setTaskState(T.getTask(a.id)!, 'active', DIRECTOR);
  T.setTaskState(T.getTask(a.id)!, 'paused', DIRECTOR);
  T.setTaskState(T.getTask(a.id)!, 'active', DIRECTOR);
  tick();
  assert.equal(nudges().length, 1, 'active and paused are the director\'s own moves');
  // A command still running: something is running, so no nudge even after a change.
  T.createTask(p, { title: 'Queued B', state: 'scheduled', origin: 'user' }, T.USER);
  db.run("INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, command, started_at) VALUES ('cmd_x', ?, 'ag_x', 'ag_x', 'npm test', ?)", p, db.now());
  tick();
  assert.equal(nudges().length, 1, 'a command runs');
  db.run("UPDATE running_commands SET ended_at = ? WHERE id = 'cmd_x'", db.now());
  tick();
  assert.equal(nudges().length, 2, 'a new task and nothing running');
  tick();
  assert.equal(nudges().length, 2, 'never twice in a row');
});
