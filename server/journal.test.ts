import { SCRATCH } from './testenv.ts';
// Decisions change the Spec (journal.ts): log_journal kind decision needs doc, and is refused unless that entry was
// changed (or created, or has an edit card) in the same task or discussion, or spec_already says why; a discussion's
// conclusion needs a Spec change in it; complete_task refuses a task whose recorded decisions left the Spec unchanged.
// `node --test server/journal.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const { createDiscussion } = await import('./discussions.ts');
const { addJournal } = await import('./store.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { recordOwnerActivity } = await import('./sessions.ts');
const { finishDecisionError } = await import('./journal.ts');

const USER = { author: 'user' as const, name: 'You' };

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'jd', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  recordOwnerActivity(id);
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, director.role_id, null));
  const call = async (name: string, input: Record<string, unknown>) => {
    const res: any = await tools.find((x: any) => x.name === name)!.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
  db.run("INSERT INTO docs (id, project_id, kind, title, summary, body, created_at, updated_at) VALUES (?, ?, 'entry', 'Daily exports', 'Exports run once a day.', 'One file a day.', ?, ?)", `doc_e${id}`, id, db.now(), db.now());
  const d = createDiscussion(id, { title: 'How should exports work', origin: 'user' }, USER);
  return { pid: id, doc: `doc_e${id}`, call, d };
}

const decisions = (pid: string) => db.all("SELECT title, doc_id FROM journal WHERE project_id = ? AND kind = 'decision'", pid).map((r) => ({ ...r }));

test('a decision needs a doc, and that entry changed in the same task or discussion', async () => {
  const { pid, doc, call, d } = setup();
  const none = await call('log_journal', { kind: 'decision', title: 'Exports are CSV', task: d.id });
  assert.equal(none.error, true);
  assert.match(none.text, /name the entry it changes with doc/);

  const unchanged = await call('log_journal', { kind: 'decision', title: 'Exports are CSV', task: d.id, doc });
  assert.equal(unchanged.error, true);
  assert.match(unchanged.text, /was not changed in/);
  assert.equal(decisions(pid).length, 0);

  // An entry changed in another discussion does not count for this one.
  const other = createDiscussion(pid, { title: 'Something else', origin: 'user' }, USER);
  assert.ok(!(await call('set_doc', { id: doc, body: 'One CSV file a day.', wording_only: true, because: other.id })).error);
  assert.equal((await call('log_journal', { kind: 'decision', title: 'Exports are CSV', task: d.id, doc })).error, true);

  // Updated in this discussion: accepted, and it shows on the entry.
  assert.ok(!(await call('set_doc', { id: doc, body: 'One CSV file a day, UTF-8.', wording_only: true, because: d.id })).error);
  const okRes = await call('log_journal', { kind: 'decision', title: 'Exports are CSV', task: d.id, doc });
  assert.equal(okRes.error, false, okRes.text);
  assert.deepEqual(decisions(pid), [{ title: 'Exports are CSV', doc_id: doc }]);

  // Other kinds are not checked.
  assert.equal((await call('log_journal', { kind: 'note', title: 'A note', task: d.id })).error, false);
});

test('a new entry created in the discussion, an open edit card, or spec_already also count', async () => {
  const { pid, doc, call, d } = setup();
  const made = await call('set_doc', { title: 'Export format', summary: 'Exports are CSV files.', section: '', because: d.id });
  assert.ok(!made.error, made.text);
  const newId = /\[\[(doc_[^\]]+)\]\]/.exec(made.text)![1];
  assert.equal((await call('log_journal', { kind: 'decision', title: 'CSV, not Parquet', task: d.id, doc: newId })).error, false);

  const card = await call('propose_doc_edit', { entry: doc, discussion: d.id, body: 'Two files a day.', rationale: 'Agreed twice daily.' });
  assert.ok(!card.error, card.text);
  assert.equal((await call('log_journal', { kind: 'decision', title: 'Twice a day', task: d.id, doc })).error, false);

  const other = createDiscussion(pid, { title: 'Another', origin: 'user' }, USER);
  assert.equal((await call('log_journal', { kind: 'decision', title: 'Keep it', task: other.id, doc, spec_already: 'short' })).error, true);
  assert.equal((await call('log_journal', { kind: 'decision', title: 'Keep it', task: other.id, doc, spec_already: 'Its text already says one file a day.' })).error, false);
});

test('a conclusion needs a Spec change in the discussion, or spec_already', async () => {
  const { doc, call, d } = setup();
  const bare = await call('task_post', { task: d.id, message: 'Conclusion: CSV daily.', conclude: true });
  assert.equal(bare.error, true);
  assert.match(bare.text, /No Spec entry changed/);
  assert.equal((await call('update_discussion', { discussion: d.id, state: 'settled', conclusion: 'CSV daily.' })).error, true);
  assert.equal((await call('propose_doc_edit', { entry: doc, discussion: d.id, summary: 'Exports run once a day, as CSV.', rationale: 'Agreed CSV.' })).error, false);
  assert.equal((await call('task_post', { task: d.id, message: 'Conclusion: CSV daily.', conclude: true })).error, false);

  const { call: call2, d: d2 } = setup();
  assert.equal((await call2('task_post', { task: d2.id, message: 'Answered: it already works.', conclude: true, spec_already: 'A question about use; nothing in the Spec changes.' })).error, false);
});

test('complete_task: decisions recorded on the task must have changed their entries', () => {
  const { pid, doc, d } = setup();
  addJournal(pid, null, 'decision', 'An old unbacked decision', '', d.id, doc);
  assert.match(finishDecisionError(d.id) ?? '', /left the Spec unchanged/);
  assert.equal(finishDecisionError(d.id, 'The entry already says this, word for word.'), null);
  const t2 = createDiscussion(pid, { title: 'Clean', origin: 'user' }, USER);
  addJournal(pid, null, 'decision', 'Already said', '', t2.id, doc, 'Its summary already says it exactly.');
  assert.equal(finishDecisionError(t2.id), null);
});
