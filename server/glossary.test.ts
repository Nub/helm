import { SCRATCH } from './testenv.ts';
// The project glossary (glossary.ts): resolution by name, acronym and alias, refused duplicates, merge, find kind term,
// terms in a builder's brief, proposals in the batch record, and the director's prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { defaultStructure, buildSystemPrompt, migrateRolePrompts, DIRECTOR_REVIEW_NEW, DIRECTOR_REVIEW_OLD } = await import('./structure.ts');
// Older prompts also predate the removal of reviews (structure.ts DIRECTOR_PROMPT_REVIEWS).
// Older prompts had neither the review change nor the meter rule (meter.ts).
const unreview = (p: string) => p.replace(DIRECTOR_REVIEW_NEW, DIRECTOR_REVIEW_OLD).replace(/\n- After each turn a <helm-meter>[^\n]*/, "");
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const g = await import('./glossary.ts');
const { findInProject, setRankedSearchOn } = await import('./search.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { workerBrief } = await import('./freshworker.ts');
const { resolveRef } = await import('./refs.ts');

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'gloss', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const structure = defaultStructure();
  const role = structure.roles.find((r) => r.id !== structure.root)!;
  const builder = runtime.createAgent(project, director, role, 'Builder A', 'Build it.');
  const task = tasks.createTask(id, { title: 'Shard the ledger', state: 'active', origin: 'director', description: 'x', driver_agent_id: builder.id } as any, tasks.USER);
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
const ok = <T>(r: { term: T } | { error: string }): T => {
  if ('error' in r) throw new Error(r.error);
  return r.term;
};

test('name, acronym and alias resolve to one term, in any case', () => {
  const { project } = setup();
  const t = ok(g.createTerm(project.id, { name: 'Batch record', meaning: 'The journal entry Helm writes when builders finish.', acronym: 'BR', aliases: ['batch note'] }, g.USER_WHO));
  for (const w of ['batch record', 'BATCH RECORD', 'br', 'Br', 'Batch  Note', t.id]) assert.equal(g.resolveTerm(project.id, w)?.id, t.id, w);
  assert.equal(g.resolveTerm(project.id, 'batch'), undefined);
  // Another project's wording is its own.
  const other = setup().project;
  assert.equal(g.resolveTerm(other.id, 'BR'), undefined);
});

test('a wording that belongs to another term is refused, naming that term', () => {
  const { project } = setup();
  const a = ok(g.createTerm(project.id, { name: 'Fresh builder', meaning: 'A builder started for one task.', aliases: ['worker'] }, g.USER_WHO));
  const b = ok(g.createTerm(project.id, { name: 'Director', meaning: 'The agent that plans the project.' }, g.USER_WHO));
  const r1 = g.updateTerm(b.id, { add_aliases: ['Worker'] }, g.USER_WHO);
  assert.ok('error' in r1 && r1.error.includes('Fresh builder') && r1.error.includes(a.id), JSON.stringify(r1));
  const r2 = g.createTerm(project.id, { name: 'WORKER', meaning: 'x' }, g.USER_WHO);
  assert.ok('error' in r2 && r2.error.includes(a.id));
  // A renamed term keeps its old name as an alias.
  const renamed = ok(g.updateTerm(b.id, { name: 'Lead' }, g.USER_WHO));
  assert.deepEqual(renamed.aliases, ['Director']);
  assert.equal(g.resolveTerm(project.id, 'director')?.id, b.id);
});

test('merging moves wordings, links, uses and history, and the old id keeps resolving', () => {
  const { project } = setup();
  const keep = ok(g.createTerm(project.id, { name: 'Spec entry', meaning: 'One statement of what must be true.', links: ['doc_0000000001'] }, g.USER_WHO));
  const gone = ok(g.createTerm(project.id, { name: 'Doc', meaning: 'Old word for a Spec entry.', acronym: 'SE', aliases: ['document'], links: ['server/docs.ts'] }, { name: 'Director', agentId: null }));
  const merged = ok(g.mergeTerms(keep.id, gone.id, g.USER_WHO));
  assert.deepEqual(merged.aliases, ['Doc', 'document']);
  assert.equal(merged.acronym, 'SE');
  assert.deepEqual(merged.links, ['doc_0000000001', 'server/docs.ts']);
  for (const w of ['doc', 'Document', 'se', gone.id]) assert.equal(g.resolveTerm(project.id, w)?.id, keep.id, w);
  assert.equal(resolveRef(gone.id)?.title, 'Spec entry');
  assert.equal(resolveRef(keep.id)?.href, `#/p/${project.id}/glossary/${keep.id}`);
  assert.deepEqual(g.termHistory(keep.id).map((h) => h.action), ['merged', 'created', 'created']);
  assert.equal(g.listTerms(project.id).length, 1);
});

test('set_term (director) creates, aliases, merges and removes; builders only propose', async () => {
  const { project, director, builder, task } = setup();
  const dir = toolsFor(director);
  const b = toolsFor(builder);
  assert.equal((await b('set_term', { name: 'x', meaning: 'y' })).text, 'missing');
  assert.equal((await dir('propose_term', { name: 'x', meaning: 'y' })).text, 'missing');
  const c = await dir('set_term', { name: 'Quiet hours', meaning: 'When Helm sends no notifications.', acronym: 'QH' });
  assert.ok(!c.error, c.text);
  const id = /\[\[(term_[0-9a-f]{10})\]\]/.exec(c.text)![1];
  const al = await dir('set_term', { term: 'qh', add_aliases: ['do not disturb'] });
  assert.ok(!al.error && al.text.includes('do not disturb'), al.text);
  // A builder's proposal: refused when the wording is taken, recorded with its thread otherwise.
  const taken = await b('propose_term', { name: 'Do Not Disturb', meaning: 'x' });
  assert.ok(taken.error && taken.text.includes(id), taken.text);
  const p = await b('propose_term', { name: 'Silent mode', meaning: 'No sounds at night.' });
  assert.ok(!p.error, p.text);
  const pid = /\[\[(term_[0-9a-f]{10})\]\]/.exec(p.text)![1];
  assert.equal(g.getTerm(pid)!.proposed, true);
  assert.equal(g.termHistory(pid)[0].thread_id, task.id);
  const lines = g.takeProposals(project.id);
  assert.match(lines, /Silent mode/);
  assert.match(lines, new RegExp(`by Builder A on \\[\\[${task.id}\\]\\]`));
  assert.equal(g.takeProposals(project.id), '', 'told once');
  const m = await dir('set_term', { term: `[[${id}]]`, merge: ['silent mode'] });
  assert.ok(!m.error && /Merged Silent mode/.test(m.text), m.text);
  assert.equal(g.resolveTerm(project.id, 'silent mode')?.id, id);
  const lt = await b('list_terms', { query: 'QH' });
  assert.match(lt.text, /"QH" is Quiet hours/);
  const rm = await dir('set_term', { term: 'Quiet hours', remove: true });
  assert.ok(!rm.error);
  assert.equal(g.listTerms(project.id).length, 0);
});

test('find kind term, ranked and by words, by name, acronym and alias', async () => {
  const { project } = setup();
  const t = ok(g.createTerm(project.id, { name: 'Zorblat cache', meaning: 'Where rendered frames wait.', acronym: 'ZC', aliases: ['frame stash'] }, g.USER_WHO));
  for (const ranked of [false, true]) {
    setRankedSearchOn(() => ranked);
    if (ranked) {
      const { buildStep } = await import('./searchindex.ts');
      while (buildStep()) {}
    }
    for (const q of ['zorblat', 'frame stash', 'rendered frames']) {
      const hits = findInProject(project.id, q, 'term');
      assert.ok(hits.some((h) => h.kind === 'term' && h.ref === `[[${t.id}]]`), `${ranked ? 'ranked' : 'words'} ${q}: ${JSON.stringify(hits)}`);
    }
  }
});

test("a builder's brief lists the terms its task uses; the director's prompt carries the terms", () => {
  const { project, director, task, structure } = setup();
  const used = ok(g.createTerm(project.id, { name: 'Ledger shard', meaning: 'One slice of the ledger, owned by one node.', acronym: 'LS', aliases: ['shard'] }, g.USER_WHO));
  ok(g.createTerm(project.id, { name: 'Heartbeat', meaning: 'The runner saying it is alive.' }, g.USER_WHO));
  ok(g.createTerm(project.id, { name: 'Unused idea', meaning: 'Never mentioned.', acronym: 'UI' }, g.USER_WHO));
  db.run('UPDATE tasks SET description = ? WHERE id = ?', 'Split every shard in two; the ui must not change.', task.id);
  const brief = workerBrief(tasks.getTask(task.id)!);
  assert.match(brief, /Terms this task uses/);
  assert.match(brief, /- Ledger shard \(LS; also shard\): One slice/);
  assert.ok(!brief.includes('Heartbeat'), 'a term the task does not use is left out');
  assert.ok(!brief.includes('Unused idea'), 'an acronym matches as written, not as a lower-case word');
  assert.equal(g.getTerm(used.id)!.uses, 1);

  const root = structure.roles.find((r) => r.id === structure.root)!;
  const prompt = buildSystemPrompt(project, structure, root, director, undefined);
  assert.match(prompt, /# Glossary/);
  assert.ok(prompt.includes(`- Ledger shard (LS; also shard) [[${used.id}]]: One slice`), prompt.slice(prompt.indexOf('# Glossary'), prompt.indexOf('# Glossary') + 800));
  // Most used first.
  assert.ok(prompt.indexOf('Ledger shard') < prompt.indexOf('Heartbeat'));
  assert.match(prompt, /When the user says a known term another way, answer with the preferred name/);
  // Builders are not given the list.
  const b = db.get("SELECT * FROM agents WHERE project_id = ? AND parent_id IS NOT NULL", project.id)!;
  const bp = buildSystemPrompt(project, structure, structure.roles.find((r) => r.id === b.role_id)!, b, director);
  assert.ok(!bp.includes('# Glossary'));
});

test('a director role on the instructions from before the glossary moves to the current ones', () => {
  const s = defaultStructure();
  const root = s.roles.find((r) => r.id === s.root)!;
  const current = root.prompt;
  // Before the glossary there were no project tools either.
  root.prompt = unreview(current).replace(/- Keep the glossary[^\n]*\n/, '').replace(/- Keep the project's tools[^\n]*\n/, '');
  assert.notEqual(root.prompt, current);
  assert.ok(migrateRolePrompts(s));
  assert.equal(s.roles.find((r) => r.id === s.root)!.prompt, current);
});
