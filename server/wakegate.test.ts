import { SCRATCH } from './testenv.ts';
// The director's wake-up gate (wakegate.ts): `node --test server/wakegate.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { addEvent } = await import('./store.ts');
const haiku = await import('./haiku.ts');
const gate = await import('./wakegate.ts');

// Haiku stand-in: fold unless a task is ready to start; every call is kept.
const asked: string[] = [];
haiku.setHaikuStandIn((kind, prompt) => {
  assert.equal(kind, gate.WAKE_KIND);
  asked.push(prompt);
  const ready = /\(ready\)/.test(prompt);
  return { verdict: ready ? 'wake' : 'fold', confidence: 0.9, reason: ready ? 'a task can start' : 'every task is blocked on the user' };
});

const USER = { author: 'user' as const, name: 'You' };
const HELM = { kind: 'system' as const, name: 'Helm' };
const NOTHING = '<helm-note>The user is still away and nothing is running. Tasks not blocked on the user: 1 scheduled (list_tasks). Take the next one in queue order.</helm-note>';

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'wg', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  return { project, director: runtime.rootAgent(project) };
}
function blockedTask(projectId: string, state: string) {
  const t = tasks.createTask(projectId, { title: `Blocked ${state}`, state, origin: 'user' }, USER);
  db.run("INSERT INTO inbox (id, project_id, task_id, kind, title, created_at) VALUES (?,?,?,'question','Which one?',?)", db.newId('ib'), projectId, t.id, db.now());
  return t;
}

test('gateKind: only presence, Focus, Spec size, nothing-running notes and plain project messages are candidates', () => {
  const kinds = (text: string, from: any) => gate.gateKind(text, from);
  assert.equal(kinds(NOTHING, HELM), 'nothing-running');
  assert.equal(kinds('<helm-note kind="focus">This week\'s Focus: …</helm-note>', HELM), 'focus');
  assert.equal(kinds('<helm-note kind="spec-size">The Spec has 80 entries…</helm-note>', HELM), 'spec-size');
  assert.equal(kinds('<project-message discussion="task_1" title="x" from="Other">\nFYI\n</project-message>', { kind: 'agent', name: 'Other director' }), 'project-message');
  // Never gated.
  assert.equal(kinds('<project-message discussion="task_1" title="x" from="Other" work="request">\nDo it\n</project-message>', { kind: 'agent', name: 'Other director' }), null, 'work request');
  assert.equal(kinds('The user is still away and nothing is running.', { kind: 'user', name: 'You' }), null, 'the user');
  assert.equal(kinds('<helm-note kind="progress">Progress check</helm-note>', HELM), null, 'progress check');
  assert.equal(kinds('<helm-note>The user edited the Spec entry "X".</helm-note>', HELM), null, 'a user action');
  assert.equal(kinds(`<helm-note>${NOTHING.slice(11, -12)}\n\nThe user added task_abc as Scheduled.</helm-note>`, HELM), null, 'joined with another note');
  assert.equal(kinds('<agent-question from="Builder A">Which?</agent-question>', { kind: 'agent', name: 'Builder A' }), null, 'builder question');
  assert.equal(kinds('<permission-requests count="1">…</permission-requests>', HELM), null, 'permission requests');
  assert.equal(kinds('<user-answer request="ib_1">Yes</user-answer>', HELM), null, 'an answer');
});

test('a "nothing running" note with only blocked tasks is folded into the next wake; one with a scheduled task waiting wakes', async () => {
  const { project, director } = setup();
  blockedTask(project.id, 'scheduled');
  blockedTask(project.id, 'waiting');
  asked.length = 0;
  assert.equal(await gate.gateWake(director, NOTHING, HELM), true, 'folded');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /blocked on the user/);
  assert.equal(gate.foldedCount(project.id), 1);
  const row = db.get("SELECT * FROM haiku_decisions WHERE kind = ? AND project_id = ? ORDER BY id DESC LIMIT 1", gate.WAKE_KIND, project.id)!;
  assert.equal(row.verdict, 'fold');

  // The next real wake carries it; a turn that acts on nothing it named leaves the fold standing.
  const ev = addEvent(director, 'inbound', { from: { kind: 'user', name: 'You' }, text: 'hi' });
  const block = gate.takeFolded(director, ev);
  assert.match(block, /<folded-notes count="1">[\s\S]*nothing is running/);
  assert.equal(gate.foldedCount(project.id), 0);
  addEvent(director, 'tool', { id: 'x', name: 'list_tasks', input: '{}' });
  gate.settleFolded(director.id);
  assert.equal(db.get('SELECT outcome FROM haiku_decisions WHERE id = ?', row.id)!.outcome, 'unknown', 'the note names no task');

  // A scheduled task ready to start: woken, without asking Haiku.
  const ready = tasks.createTask(project.id, { title: 'Ready one', state: 'scheduled', origin: 'user' }, USER);
  asked.length = 0;
  assert.equal(await gate.gateWake(director, NOTHING, HELM), false, 'woken');
  assert.equal(asked.length, 0);
  assert.equal(gate.foldedCount(project.id), 0);
  db.run("UPDATE tasks SET state = 'dropped' WHERE id = ?", ready.id);
});

test('a Focus note while a task is ready wakes (Haiku says so); its outcome comes from the turn it started', async () => {
  const { project, director } = setup();
  tasks.createTask(project.id, { title: 'Ready', state: 'waiting', origin: 'user' }, USER);
  assert.equal(await gate.gateWake(director, '<helm-note kind="focus">Focus: review time. Act on it.</helm-note>', HELM), false);
  const row = db.get('SELECT * FROM haiku_decisions WHERE kind = ? AND project_id = ? ORDER BY id DESC LIMIT 1', gate.WAKE_KIND, project.id)!;
  assert.equal(row.verdict, 'wake');
  gate.settleFolded(director.id);
  assert.equal(db.get('SELECT outcome FROM haiku_decisions WHERE id = ?', row.id)!.outcome, 'overridden', 'its turn made no tool call');
});

test('a folded note naming a task the director then acts on is overridden', async () => {
  const { project, director } = setup();
  const t = blockedTask(project.id, 'waiting');
  const note = `<project-message discussion="task_peer" title="FYI" from="Other">\nHeads-up about ${t.id}.\n</project-message>`;
  assert.equal(await gate.gateWake(director, note, { kind: 'agent', name: 'Other director' }), true);
  const ev = addEvent(director, 'inbound', { from: { kind: 'user', name: 'You' }, text: 'next' });
  gate.takeFolded(director, ev);
  addEvent(director, 'tool', { id: 'y', name: 'mcp__helm__task_post', input: JSON.stringify({ task: t.id, message: 'noted' }) });
  gate.settleFolded(director.id);
  const row = db.get('SELECT * FROM haiku_decisions WHERE kind = ? AND project_id = ? ORDER BY id DESC LIMIT 1', gate.WAKE_KIND, project.id)!;
  assert.equal(row.outcome, 'overridden');
});

test('Haiku off: nothing is gated', async () => {
  const { project, director } = setup();
  const { setSetting } = await import('./settings.ts');
  setSetting(project.id, 'haiku_checks', false);
  blockedTask(project.id, 'scheduled');
  asked.length = 0;
  assert.equal(await gate.gateWake(director, NOTHING, HELM), false);
  assert.equal(asked.length, 0);
});
