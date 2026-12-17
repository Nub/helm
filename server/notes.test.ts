import './testenv.ts';
// Notes from Helm to a director (agents.ts tellDirector): several within a moment go as one message, the same text once.
// `node --test server/notes.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const agents = await import('./agents.ts');
const sent: { to: string; text: string }[] = [];
agents.bindAgentOps('test', {
  send: async (to: string, text: string) => void sent.push({ to, text }),
  close: async () => {},
  interrupt: async () => {},
  restartForProjects: () => {},
  resolvePermission: () => {},
  liveAgentIds: () => new Set(),
} as any);

test('notes to one director within a moment are coalesced into one message; a repeated text goes once', async () => {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, structure, created_at, updated_at) VALUES (?,?,?,?,?,?)', id, 'n', '/nonexistent', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  db.run("INSERT INTO agents (id, project_id, role_id, name, model, status, created_at, updated_at) VALUES (?, ?, 'director', 'Director', 'x', 'idle', ?, ?)", db.newId('ag'), id, db.now(), db.now());
  const nudge = 'The user is still away and nothing is running.';
  await Promise.all([agents.tellDirector(id, 'Task A is ready.'), agents.tellDirector(id, nudge), agents.tellDirector(id, nudge), agents.tellDirector(id, 'Task B is ready.')]);
  assert.equal(sent.length, 1, 'one message');
  assert.equal(sent[0].text, `<helm-note>Task A is ready.\n\n${nudge}\n\nTask B is ready.</helm-note>`);
  await agents.tellDirector(id, nudge);
  assert.equal(sent.length, 2, 'a later note is its own message');
});
