import { SCRATCH } from './testenv.ts';
// Every open request shows where it lives, not only on the global Home (task_3b56c47d51): for each home a request can
// have, the global Home's list (/api/inbox, reqstate.ts openRequestRows), its task or discussion page (taskDetail), the
// project's Needs you (needingResponse, projectState.inbox) and the timeline (projectTimeline) all have it.
// `node --test server/requests.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const disc = await import('./discussions.ts');
const req = await import('./requests.ts');
const rs = await import('./reqstate.ts');
const { mergeTasks } = await import('./merge.ts');
const { projectTimeline } = await import('./timeline.ts');
const { projectState } = await import('./store.ts');

const USER = { author: 'user' as const, name: 'You' };
const DAY = 86_400_000;
req.requestNotices.one = () => {};
req.requestNotices.many = () => {};

const ask = (projectId: string, taskId: string | null, title: string, agentId: string | null = null) =>
  rs.insertRequest({ projectId, agentId, kind: 'question', title, body: title, importance: 3, blocking: false, taskId, status: 'open' });

/** Where the request is listed: every view must say yes for each, or a request is on Home and missing on its page. */
function whereShown(projectId: string, id: string) {
  const home = rs.openRequestRows().find((r) => r.id === id);
  const homeId = home?.home_id as string | undefined;
  const detail = homeId ? tasks.taskDetail(homeId) : null;
  const tl = projectTimeline(projectId);
  const item = tl.tasks.find((t) => t.id === homeId);
  const needs = req.needingResponse((t) => ({ id: t.id, ...req.needsView(t.id) }), projectId);
  return {
    globalHome: !!home,
    page: !!detail?.task.requests?.some((r: { id: string }) => r.id === id),
    timeline: !!item && !!item.needs && item.needs_count > 0,
    projectNeeds: needs.projects.some((p) => p.items.some((i: { requests: { id: string }[] }) => i.requests.some((r) => r.id === id))),
    projectInbox: !!projectState(projectId)!.inbox.some((r) => r.id === id && r.status === 'open'),
    homeId,
    item,
  };
}

function assertEverywhere(projectId: string, id: string, what: string) {
  const w = whereShown(projectId, id);
  assert.deepEqual(
    { globalHome: w.globalHome, page: w.page, timeline: w.timeline, projectNeeds: w.projectNeeds, projectInbox: w.projectInbox },
    { globalHome: true, page: true, timeline: true, projectNeeds: true, projectInbox: true },
    `${what}: shown on every view`,
  );
  return w;
}

test('every home a request can have: on Home, its own page, the project Needs you and the timeline', () => {
  const p = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', p, 'homes', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', p)!;

  // A task in each state.
  for (const state of ['planning', 'waiting', 'scheduled', 'active', 'paused', 'done', 'dropped']) {
    const t = tasks.createTask(p, { title: `A ${state} task`, state, origin: 'user' }, USER);
    if (state === 'done' || state === 'dropped') db.run('UPDATE tasks SET finished_at = ? WHERE id = ?', db.now(), t.id);
    const w = assertEverywhere(p, ask(p, t.id, `Question on the ${state} task`), `a ${state} task`);
    assert.equal(w.item!.home, undefined, 'a task is a task on the timeline');
  }

  // A task finished long before the timeline's window: still on it while a request is open.
  const old = tasks.createTask(p, { title: 'Long done', state: 'done', origin: 'user' }, USER);
  db.run('UPDATE tasks SET finished_at = ?, updated_at = ?, created_at = ? WHERE id = ?', db.now() - 90 * DAY, db.now() - 90 * DAY, db.now() - 91 * DAY, old.id);
  assertEverywhere(p, ask(p, old.id, 'A late question on an old task'), 'a task outside the range');

  // A discussion, and a request whose task id is a discussion's.
  const d = disc.createDiscussion(p, { title: 'Pick a format', origin: 'user' }, USER);
  const w = assertEverywhere(p, ask(p, d.id, 'Parquet or CSV?'), 'a discussion');
  assert.equal(w.item!.home, 'discussion');
  assert.equal(w.item!.lane, 'Needs you');

  // A holder: an agent with no task files a request ("Requests from …"); Helm's own holder too.
  const director = runtime.rootAgent(project);
  const structure = defaultStructure();
  const role = structure.roles.find((r) => r.id !== structure.root && !r.canSpawn.length)!;
  const a = runtime.createAgent(project, director, role, 'Engineer', 'Build it.');
  const filed = req.createRequest({ projectId: p, agentId: a.id, kind: 'question', title: 'Which host?', body: 'Which host?', importance: 3, blocking: false });
  assert.ok(filed.home.requests_agent_id, 'filed in the agent holder');
  assert.equal(assertEverywhere(p, filed.id, 'a holder').item!.home, 'holder');
  const helm = req.createRequest({ projectId: p, agentId: null, kind: 'action', title: 'Update Helm', body: 'Press Update now.', importance: 3, blocking: false });
  assert.equal(assertEverywhere(p, helm.id, "Helm's holder").item!.home, 'holder');

  // A discussion turned into a task (same id).
  const conv = disc.createDiscussion(p, { title: 'Faster search', origin: 'user' }, USER);
  const convAsk = ask(p, conv.id, 'Index titles only?');
  disc.discussionToTask(tasks.getTask(conv.id)!, { state: 'waiting', origin: 'user' }, USER);
  const cw = assertEverywhere(p, convAsk, 'a discussion turned into a task');
  assert.equal(cw.homeId, conv.id);
  assert.equal(cw.item!.home, undefined);

  // A task merged into another: its requests follow it to the kept task, also one filed on the merged id later.
  const keep = tasks.createTask(p, { title: 'Keep me', state: 'waiting', origin: 'user' }, USER);
  const gone = tasks.createTask(p, { title: 'Merge me', state: 'waiting', origin: 'user' }, USER);
  const before = ask(p, gone.id, 'Asked before the merge');
  const merged = mergeTasks(p, keep.id, [gone.id], 'Same work.', USER);
  assert.ok(!('error' in merged), JSON.stringify(merged));
  const after = ask(p, gone.id, 'Asked on the merged id');
  for (const id of [before, after]) assert.equal(assertEverywhere(p, id, 'a merged task').homeId, keep.id);
  assert.equal(projectTimeline(p).tasks.find((t) => t.id === keep.id)!.needs_count, 2);

  // Answered in chat but still open: the user wrote on the task; the request stays listed until it is settled.
  const chat = tasks.createTask(p, { title: 'Chatty', state: 'active', origin: 'user' }, USER);
  const chatAsk = ask(p, chat.id, 'Keep the old flag?');
  tasks.addTaskMessage(chat, USER, 'Yes, keep it.');
  assertEverywhere(p, chatAsk, 'a request answered in words');

  // Every open request of the project, whatever its home: the global Home never lists one the project views miss.
  for (const r of rs.openRequestRows({ projectId: p })) assertEverywhere(p, r.id, `request ${r.title}`);

  // Settled: gone from every view at once.
  rs.moveRequest(chatAsk, 'answered', { answer: 'Yes' });
  const g = whereShown(p, chatAsk);
  assert.equal(g.globalHome || g.page || g.projectNeeds, false);
  assert.equal(projectTimeline(p).tasks.find((t) => t.id === chat.id)!.needs, '');
});
