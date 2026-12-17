import { SCRATCH } from './testenv.ts';
// Brief check (briefcheck.ts): a Scheduled brief whose Done when drops the user's ask is held with the ask named, a
// complete one passes, brief_ok overrides, and the outcomes are logged. Against a Claude stand-in that answers
// "missing" when the user's words ask for a CSV export and the brief never mentions CSV.
// `node --test server/briefcheck.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const standin = join(SCRATCH, 'brief-standin.mjs');
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
// Only Haiku calls carry a JSON schema; a builder Helm dispatches gets nothing.
if (!process.argv.some((a) => a.startsWith('--json-schema'))) process.exit(1);
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize' ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type !== 'user') return;
  const c = m.message?.content;
  const text = typeof c === 'string' ? c : (c ?? []).map((b) => b.text ?? '').join('\\n');
  const brief = (text.split('<brief>')[1] ?? '').split('</brief>')[0];
  const words = (text.split('<user_words>')[1] ?? '').split('</user_words>')[0];
  const miss = /CSV/.test(words) && !/CSV/.test(brief);
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, duration_api_ms: 5, num_turns: 1, result: '', session_id: 's', total_cost_usd: 0.001,
    usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    structured_output: miss ? { verdict: 'missing', confidence: 0.9, reason: 'stand-in', missing: ['the CSV export the user asked for'] } : { verdict: 'complete', confidence: 0.9, reason: 'stand-in', missing: [] } });
});
`,
);
chmodSync(standin, 0o755);
process.env.HELM_CLAUDE_PATH = standin;

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { addEvent } = await import('./store.ts');
const brief = await import('./briefcheck.ts');
const { helmTools, toolAccess } = await import('./tools.ts');

const USER = { author: 'user' as const, name: 'You' };
const ASKS = 'Add a report page with a weekly chart, and a CSV export of the rows.';
const DROPS = '## Features\n- Report page with a weekly chart\n\n## Done when\n1. The report page shows the weekly chart.\n2. Typecheck passes.';
const COVERS = `${DROPS}\n3. A CSV export downloads the rows.`;

function project(name: string) {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const p = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  return { p, director: runtime.rootAgent(p) };
}
const decisions = (pid: string) => db.all("SELECT verdict, outcome, subject_id FROM haiku_decisions WHERE project_id = ? AND kind = 'brief_check' ORDER BY id", pid);

test('doneWhenOf reads the Done when section only', () => {
  assert.equal(brief.doneWhenOf(COVERS), '1. The report page shows the weekly chart.\n2. Typecheck passes.\n3. A CSV export downloads the rows.');
  assert.equal(brief.doneWhenOf('## Done when\n1. a\n## Notes\nx'), '1. a');
  assert.equal(brief.doneWhenOf('no lists'), '');
});

test("the user's words: thread posts, the discussion it came from, the director's chat; not agents'", () => {
  const { p, director } = project('b1');
  addEvent(director, 'inbound', { from: { kind: 'user' }, text: ASKS });
  addEvent(director, 'inbound', { from: { kind: 'agent' }, text: 'an agent wants a PDF' });
  const d = tasks.createTask(p.id, { title: 'Reports talk', state: 'waiting', origin: 'user' } as any, USER);
  tasks.addTaskMessage(d, USER, 'Weekly, not daily.');
  const t = tasks.createTask(p.id, { title: 'Reports', state: 'waiting', origin: 'director' } as any, USER);
  db.run('INSERT INTO discussion_tasks (discussion_id, task_id, created_at) VALUES (?,?,?)', d.id, t.id, db.now());
  tasks.addTaskMessage(t, USER, 'Keep it on one page.');
  tasks.addTaskMessage(t, { author: 'director', name: 'Director' } as any, 'Director note');
  const w = brief.userWords({ taskId: t.id, agentId: director.id });
  assert.equal(w.length, 3);
  assert.ok(w.some((x) => x.includes('CSV export') && x.startsWith('In the conversation')));
  assert.ok(w.some((x) => x.includes('Weekly, not daily') && x.startsWith('In the discussion')));
  assert.ok(w.some((x) => x.includes('one page') && x.startsWith('In the task thread')));
  assert.ok(!w.some((x) => /PDF|Director note/.test(x)));
});

test('checkBrief: a brief dropping an ask is held with it named; fixed, it passes and the miss counts as agreed', async () => {
  const { p, director } = project('b2');
  addEvent(director, 'inbound', { from: { kind: 'user' }, text: ASKS });
  const held = await brief.checkBrief({ project: p.id, agentId: director.id, taskId: null, title: 'Reports', description: DROPS });
  assert.equal(held.held, true);
  assert.deepEqual(held.missing, ['the CSV export the user asked for']);
  assert.match(brief.heldText(held, null), /nothing was created[^]*- the CSV export the user asked for[^]*brief_ok/);
  const passed = await brief.checkBrief({ project: p.id, agentId: director.id, taskId: null, title: 'Reports', description: COVERS });
  assert.equal(passed.held, false);
  assert.deepEqual(decisions(p.id).map((r) => [r.verdict, r.outcome]), [['missing', 'agreed'], ['complete', null]]);
});

test('checkBrief: brief_ok passes a held brief without a call and counts as overridden; no user words, no call', async () => {
  const { p, director } = project('b3');
  addEvent(director, 'inbound', { from: { kind: 'user' }, text: ASKS });
  assert.equal((await brief.checkBrief({ project: p.id, agentId: director.id, taskId: null, title: 'R', description: DROPS })).held, true);
  const ok = await brief.checkBrief({ project: p.id, agentId: director.id, taskId: null, title: 'R', description: DROPS, briefOk: 'the user dropped CSV later' });
  assert.equal(ok.held, false);
  assert.deepEqual(decisions(p.id).map((r) => [r.verdict, r.outcome]), [['missing', 'overridden']]);
  const { p: q, director: d2 } = project('b4');
  assert.equal((await brief.checkBrief({ project: q.id, agentId: d2.id, taskId: null, title: 'R', description: DROPS })).held, false);
  assert.equal(decisions(q.id).length, 0);
});

test('update_task to Scheduled: held with the ask named and nothing changed; the fixed brief is scheduled', async () => {
  const { p, director } = project('b5');
  const t = tasks.createTask(p.id, { title: 'Reports', state: 'waiting', origin: 'director', description: DROPS } as any, USER);
  tasks.addTaskMessage(t, USER, ASKS);
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(JSON.parse(p.structure), director.role_id, director.parent_id));
  const upd = tools.find((x: any) => x.name === 'update_task')!;
  const quick = { quick_fix: true, touches: ['server/report.ts'] };
  const res: any = await upd.handler({ task: t.id, state: 'scheduled', ...quick }, {});
  assert.equal(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /Brief check \(Haiku\): the task "Reports" \[\[task_\w+\]\] stays where it is[^]*CSV export[^]*Nothing was changed/);
  assert.equal(tasks.getTask(t.id)!.state, 'waiting');
  const ok: any = await upd.handler({ task: t.id, state: 'scheduled', description: COVERS, ...quick }, {});
  assert.notEqual(ok.isError, true, ok.content[0].text);
  assert.ok(['scheduled', 'active'].includes(tasks.getTask(t.id)!.state)); // dispatch may start it at once
  assert.deepEqual(decisions(p.id).map((r) => [r.verdict, r.outcome, r.subject_id]), [['missing', 'agreed', `task:${t.id}`], ['complete', null, `task:${t.id}`]]);
});
