import { SCRATCH } from './testenv.ts';
// Short output (brevity.ts) is guidance only: nothing long is refused, held or sent back; short fields are capped
// cleanly; the setting turns the prompt's guidance off.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { defaultStructure, buildSystemPrompt } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const store = await import('./store.ts');
const br = await import('./brevity.ts');
const { setSetting, settingsView } = await import('./settings.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { createTask } = await import('./tasks.ts');

function makeProject() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'br', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const structure = defaultStructure();
  const role = structure.roles.find((r) => r.id !== structure.root && !r.canSpawn.length)!;
  const worker = runtime.createAgent(project, director, role, 'Engineer', 'Build it.');
  return { project, director, worker, structure, role };
}

const sent: { to: string; text: string }[] = [];
const rt = { spawn: async () => 'no', send: async (to: string, text: string) => void sent.push({ to, text }), close: async () => {}, markComplete: () => {} };
function toolsFor(agent: any) {
  const project = db.get('SELECT * FROM projects WHERE id = ?', agent.project_id)!;
  const tools = helmTools(agent.id, rt as any, toolAccess(JSON.parse(project.structure), agent.role_id, agent.parent_id));
  return async (name: string, input: Record<string, unknown>) => {
    const t = tools.find((x: any) => x.name === name)!;
    const res: any = await t.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
}
const agentRow = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
const long = (n: number) => Array.from({ length: n }, (_, i) => `- Point ${i + 1}: the server checks the input and records it.`).join('\n');

test('cutClean cuts at a sentence end, else a word break, and never loses the start', () => {
  const s = 'First sentence here. Second sentence is a bit longer. Third one runs past the limit for sure.';
  assert.deepEqual(br.cutClean(s, 60), { text: 'First sentence here. Second sentence is a bit longer.', cut: true });
  assert.deepEqual(br.cutClean('short', 60), { text: 'short', cut: false });
  const words = br.cutClean('alpha beta gamma delta epsilon zeta eta theta', 30);
  assert.equal(words.cut, true);
  assert.ok(words.text.endsWith('…') && words.text.length <= 30, words.text);
  assert.ok(!/\S…$/.test(words.text.replace(/\w+…$/, '')) && 'alpha beta gamma delta epsilon zeta eta theta'.startsWith(words.text.slice(0, -1)), 'cut at a word break');
  // A sentence end too early (under half the limit) is not used: the word break keeps more.
  assert.ok(br.cutClean('Hi. ' + 'word '.repeat(40), 60).text.length > 40);
});

test('questions of any length are sent at once, as written', async () => {
  const { worker, director } = makeProject();
  const call = toolsFor(worker);
  const q = await call('ask_manager', { question: long(15) });
  assert.equal(q.error, false, q.text);
  const c = db.get('SELECT question FROM consults WHERE asker_id = ?', worker.id)!;
  assert.ok(c.question.includes(long(15)), 'delivered as written, nothing lost or split');
  assert.ok(sent.some((m) => m.to === director.id));
  assert.doesNotMatch(q.text, /Next one|budget/i);
});

test('director thread posts of any length go through; status summaries and journal entries are cut cleanly', async () => {
  const { project, director } = makeProject();
  const call = toolsFor(director);
  const t = createTask(project.id, { title: 'A task', state: 'active', origin: 'user' }, { author: 'user', name: 'You' } as any);
  assert.equal((await call('task_post', { task: t.id, message: long(10) })).error, false);
  const summary = 'It works end to end. '.repeat(40);
  const res = await call('update_task', { task: t.id, status_summary: summary });
  assert.match(res.text, /status_summary was over 600 characters and was cut at a sentence end/);
  const saved = db.get('SELECT status_summary FROM tasks WHERE id = ?', t.id)!.status_summary as string;
  assert.ok(saved.length <= 600 && saved.endsWith('end to end.'), saved);
  const j = await call('log_journal', { kind: 'note', title: 'A title that goes on. '.repeat(10), body: 'Short body.' });
  assert.match(j.text, /title was over 140 characters/);
  const row = db.get('SELECT title, body FROM journal WHERE project_id = ? ORDER BY id DESC', project.id)!;
  assert.ok(row.title.length <= 140 && row.title.endsWith('goes on.'));
  assert.equal(row.body, 'Short body.');
});

test('the setting: short by default; the prompt carries the guidance, without numbers, only when short', async () => {
  const { project, worker, structure, role, director } = makeProject();
  assert.ok(settingsView(project.id)[0].settings.some((s: any) => s.key === 'brevity' && s.value === true));
  const prompt = () => buildSystemPrompt(project, structure, role, agentRow(worker.id), agentRow(director.id));
  assert.match(prompt(), /# Keep it short[\s\S]*Do not add detail in case it is wanted: the reader will ask\./);
  assert.doesNotMatch(prompt(), /characters and \d+ lines|Helm measures it|\[detail requested\]/);
  const dPrompt = buildSystemPrompt(project, structure, structure.roles.find((r) => r.id === structure.root)!, agentRow(director.id), undefined);
  assert.match(dPrompt, /# Keep it short[\s\S]*Lead with the answer/);
  assert.doesNotMatch(dPrompt, /characters and \d+ lines|Helm measures it|\[detail requested\]/);
  setSetting(project.id, 'brevity', false);
  assert.doesNotMatch(prompt(), /# Keep it short/);
  setSetting(project.id, 'brevity', true);
});

test('no rewrite machinery is left: brevity.ts exports only the guidance and the caps', () => {
  assert.deepEqual(Object.keys(br).sort(), ['CAPS', 'RULE', 'SHAPE', 'cutClean', 'cutNote', 'shortOn', 'summaryCut']);
});
