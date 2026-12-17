import { all, get, newId, now, run, tx } from './db.ts';
import { settleForTaskState } from './reqstate.ts';
import { taskDiscoveries } from './discoveries.ts';
import type { Row } from './db.ts';
import { noteFollowups, recordTaskTelemetry } from './telemetry.ts';
import { reportsTaskDone } from './reports.ts';
import { applyImportance } from './spec.ts';
import { attachmentView, taskAttachmentCount } from './attachments.ts';
import { agentView, alongsideLine, checklistProgress, currentTool, driverView, getChecklist, inboxView, progressOn, taskLine, touchProject, withFeedback } from './store.ts';
import { holderView, needsView } from './requests.ts';
import { watchView } from './taskwatch.ts';
import { notifyPlanReady, notifyTaskDone, safe } from './notify.ts';
import { ringBell } from './bell.ts';
import { blockedReason, nowReady, waitsView } from './waits.ts';
import { proposalSummary, proposalView, renderProposal, reviewView } from './pins.ts';
import { clockText } from './clock.ts';
import { durationText, shipText, taskTimes } from './worktime.ts';
import { checkAtRest, stateRefusal, taskHeld } from './projectmode.ts';
import { taskResent, taskWork, workTotal } from './usage.ts';
import { checkLine } from './progress.ts';

/**
 * Tasks: the units of work the user manages. Each has a state, a place in the
 * project's queue, an optional driving agent and goal/design, a status summary,
 * and a thread (task_messages plus the questions, previews and journal entries
 * that carry its task_id).
 */

export const TASK_STATES = ['planning', 'waiting', 'scheduled', 'active', 'paused', 'done', 'dropped'];
export const OPEN_TASK_STATES = ['planning', 'waiting', 'scheduled', 'active', 'paused'];
/** States an agent may create a task in. Planning only moves on when the user approves. */
export const AGENT_CREATE_STATES = ['planning', 'waiting', 'scheduled', 'active'];
/** away: created by the director while the owner was away, for a critical problem it could solve alone (origin_note says what). */
export const TASK_ORIGINS = ['user', 'director', 'doc', 'report', 'away'];

export const STATE_LABEL: Record<string, string> = {
  planning: 'Planning',
  waiting: 'Waiting',
  scheduled: 'Scheduled',
  active: 'Active',
  paused: 'Paused',
  done: 'Done',
  dropped: 'Dropped',
  open: 'Open',
  settled: 'Closed',
};

/**
 * Discussions share the tasks table (kind 'discussion'): a question or idea kept as a
 * findable thread. They are open or settled, never queued, driven or approved.
 */
export const DISCUSSION_STATES = ['open', 'settled'];
export const isDiscussion = (t: Row) => t.kind === 'discussion';
/** "task" or "discussion", for messages. */
export const kindWord = (t: Row) => (isDiscussion(t) ? 'discussion' : 'task');

/** Who did something to a task. `id` is the agent's id when an agent did it. */
export type Author = { author: 'user' | 'director' | 'system' | 'project'; name: string; id?: string };
export const USER: Author = { author: 'user', name: 'You' };

/** A task or discussion by id, or by an old id that now resolves to it (task_aliases). */
export function getTask(id: string): Row | undefined {
  return get('SELECT * FROM tasks WHERE id = ?', id) ?? get('SELECT t.* FROM task_aliases a JOIN tasks t ON t.id = a.task_id WHERE a.alias_id = ?', id);
}

/** A task on the project by id, or by exact title when that is unambiguous. */
/**
 * Why an agent may not move `task` to `state`, or null if it may. The user owns approval
 * (planning moves on only by Approve or Start) and resuming what they paused. Dropping is
 * always allowed: it is not advancing the work.
 */
export function agentStateChangeError(task: Row, state: string, agentId: string): string | null {
  if (state === task.state || state === 'dropped') return null;
  // Waiting for tasks that are not done (waits.ts).
  const blocked = state === 'active' ? blockedReason(task.id) : null;
  if (blocked) return `${taskRef(task)} cannot become Active: ${blocked}`;
  // Winding down, at rest or stopped: agents never make a task Active, nor line one up (projectmode.ts).
  const held = stateRefusal(task.project_id, state, task, agentId);
  if (held) return held;
  if (task.state === 'planning') {
    return `${taskRef(task)} is in Planning. Only the user can move it on, by pressing Approve or Start on the dashboard. Discuss it in its thread with task_post and keep the description current with the plan; you may drop it if it is no longer wanted.`;
  }
  if (task.state === 'paused' && ['waiting', 'scheduled', 'active'].includes(state) && task.paused_by !== agentId) {
    const who = !task.paused_by || task.paused_by === 'user' ? 'the user' : `another agent (${get('SELECT name FROM agents WHERE id = ?', task.paused_by)?.name ?? task.paused_by})`;
    return `${taskRef(task)} was paused by ${who}, so only ${who === 'the user' ? 'they' : 'that agent or the user'} can resume it (the user with Resume on the dashboard). Do not work on it; if you think it should resume, say so in its thread with task_post.`;
  }
  return null;
}

/** An open planning task that `title` or `docId` would duplicate, for refusing to start the same work unapproved. */
export function planningTwin(projectId: string, title: string, docId: string | null): Row | undefined {
  return get(
    "SELECT * FROM tasks WHERE project_id = ? AND state = 'planning' AND (lower(trim(title)) = lower(trim(?)) OR (? IS NOT NULL AND doc_id = ?)) ORDER BY position LIMIT 1",
    projectId, title, docId, docId,
  );
}

export function findTask(projectId: string, ref: string): Row | undefined {
  const byId = getTask(ref);
  if (byId?.project_id === projectId) return byId;
  const byTitle = all('SELECT * FROM tasks WHERE project_id = ? AND title = ?', projectId, ref);
  return byTitle.length === 1 ? byTitle[0] : undefined;
}

/** How a task is named in messages to agents. */
export const taskRef = (t: Row) => `the ${kindWord(t)} "${t.title}" [[${t.id}]]`;

/** `eventId`: the conversation event this message was filed from, if any. */
export function addTaskMessage(task: Row, by: Author, body: string, kind: 'message' | 'state' | 'summary' | 'change' | 'spec' | 'proposal' | 'recipe' | 'consolidate' | 'findings' | 'entries' = 'message', eventId: number | null = null): number {
  const id = tx(() => {
    const res = run('INSERT INTO task_messages (task_id, author, author_name, kind, body, created_at, event_id) VALUES (?,?,?,?,?,?,?)', task.id, by.author, by.name, kind, body, now(), eventId);
    run('UPDATE tasks SET updated_at = ? WHERE id = ?', now(), task.id);
    // A message in a stale discussion opens it again (discrevisit.ts).
    if (kind === 'message') run("UPDATE tasks SET state = 'open', stale_at = NULL, revisit_count = 0, revisit_at = NULL, revisit_later = 0 WHERE id = ? AND kind = 'discussion' AND state = 'stale'", task.id);
    return Number(res.lastInsertRowid);
  });
  touchProject(task.project_id);
  // The director's first post or summary in a task in Planning: the plan is there to approve (server/notify.ts).
  if ((kind === 'message' || kind === 'summary') && by.author === 'director') safe(() => notifyPlanReady(task.id, body));
  return id;
}

export function createTask(
  projectId: string,
  input: { title: string; description?: string; state: string; doc_id?: string | null; driver_agent_id?: string | null; origin: string; origin_note?: string; kind?: 'task' | 'discussion'; status_summary?: string },
  by: Author,
): Row {
  const created = tx(() => {
    const kind = input.kind ?? 'task';
    const id = newId(kind === 'discussion' ? 'disc' : 'task');
    // Only tasks are queued; a discussion keeps position 0.
    const position = kind === 'task' ? (get("SELECT MAX(position) AS p FROM tasks WHERE project_id = ? AND kind = 'task'", projectId)?.p ?? 0) + 1 : 0;
    run(
      'INSERT INTO tasks (id, project_id, kind, title, description, state, position, doc_id, driver_agent_id, origin, origin_note, status_summary, summary_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, projectId, kind, input.title, input.description ?? '', input.state, position, input.doc_id ?? null, input.driver_agent_id ?? null, input.origin, input.origin_note ?? '',
      input.status_summary ?? '', input.status_summary ? now() : null, now(), now(),
    );
    if (kind === 'task') noteTaskState(id, null, input.state);
    const task = getTask(id)!;
    addTaskMessage(task, { author: 'system', name: 'Helm' }, kind === 'task' ? `${by.name} created this task as ${STATE_LABEL[input.state]}.` : `${by.name} started this discussion.`, 'state');
    return getTask(id)!;
  });
  // Created Active with a driver: that is the driver's current task (followDriver).
  followDriver(created.id);
  // A task naming a recently finished one is its follow-up (telemetry.ts).
  if (created.kind === 'task') noteFollowups(created);
  return created;
}

/** `answering`: a request whose own answer made this change (its inline action); that answer settles it. */
export function setTaskState(task: Row, state: string, by: Author, why = '', answering?: string) {
  if (task.state === state) return;
  // The start of the stretch of work this change ends: "a result to look at" is what was posted since (notify.ts).
  const stretchStart = (get("SELECT MAX(created_at) AS t FROM task_messages WHERE task_id = ? AND kind = 'state'", task.id)?.t as number) ?? task.created_at;
  tx(() => {
    run('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?', state, now(), task.id);
    if (!isDiscussion(task)) noteTaskState(task.id, task.state, state);
    if (state === 'paused') run('UPDATE tasks SET paused_by = ?, paused_from = ? WHERE id = ?', by.author === 'user' ? 'user' : (by.id ?? 'user'), task.state, task.id);
    else run('UPDATE tasks SET paused_by = NULL, paused_from = NULL WHERE id = ?', task.id);
    addTaskMessage(task, { author: 'system', name: 'Helm' }, `${by.name} moved it from ${STATE_LABEL[task.state]} to ${STATE_LABEL[state]}${why ? `: ${why}` : '.'}`, 'state');
    // The requests this change answers (Approve, Start, Resume asked on a card) or ends (a dropped task's) settle with it.
    settleForTaskState(task.id, task.state, state, by.author === 'user', by.name, answering);
    if (state === 'done') {
      // What was fixed goes to each of its reports with the status (reports.ts).
      const fixed = reportsTaskDone(task.id, task.status_summary ?? '');
      if (fixed) addTaskMessage(task, { author: 'system', name: 'Helm' }, `Marked ${fixed} linked report${fixed === 1 ? '' : 's'} fixed.`, 'state');
    }
  });
  // The user's bell on it rings once (bell.ts); otherwise Done goes by the general setting.
  let rang = false;
  safe(() => void (rang = ringBell(task, state, by.author === 'system')));
  if (state === 'done' && !rang) safe(() => notifyTaskDone(getTask(task.id) ?? task, stretchStart));
  // The last open task another waited for is done: that one is ready, in its thread and to the director (waits.ts).
  if (state === 'done') {
    for (const r of nowReady(task.id)) {
      addTaskMessage(r, { author: 'system', name: 'Helm' }, `Ready: everything it waited for is done (last: ${taskRef(task)}).`, 'state');
      void import('./agents.ts').then((a) => a.tellDirector(r.project_id, `${taskRef(r)} is ready: everything it waited for is done (last: ${taskRef(task)}). Take it up in queue order.`)).catch(() => {});
    }
  }
  if (state === 'active') followDriver(task.id);
  // Its worktrees go once its agents have had a minute to finish (server/janitor.ts): clean ones removed (branch kept),
  // dirty ones lose only ignored build output.
  if (state === 'done' && !isDiscussion(task)) {
    void import('./janitor.ts').then((j) => j.afterTaskDoneSoon(task.id)).catch((err) => console.error('Janitor (task done):', err));
  }
  // The user's own Start, Approve or Resume is never refused by the director's rules (workrules.ts); a task with no tier
  // yet takes the default.
  if (state === 'active' && by.author === 'user') run("UPDATE tasks SET tier = 'skilled', tier_reason = 'started by the user' WHERE id = ? AND tier IS NULL", task.id);
  // The last Active task settling may end a wind down (projectmode.ts).
  if (task.state === 'active') void checkAtRest(task.project_id).catch((err) => console.error('At-rest check failed:', err));
}

/**
 * An agent's current task is the Active task it drives: a standing agent the director hands task after task (as
 * driver) files its previews, requests, reviews, tile answers and complete_task under the one it is on now, not the
 * one it was spawned for. Called when a task becomes Active and when its driver changes. Top-level agents keep none.
 */
export function followDriver(taskId: string) {
  const t = getTask(taskId);
  if (!t || t.kind !== 'task' || t.state !== 'active' || !t.driver_agent_id) return;
  run("UPDATE agents SET task_id = ?, updated_at = ? WHERE id = ? AND parent_id IS NOT NULL AND status != 'closed' AND (task_id IS NULL OR task_id != ?)", t.id, now(), t.driver_agent_id, t.id);
}

/** Replace the status summary; every summary is also kept in the thread as it was written. */
export function setTaskSummary(task: Row, summary: string, by: Author) {
  tx(() => {
    run('UPDATE tasks SET status_summary = ?, summary_at = ?, updated_at = ? WHERE id = ?', summary, now(), now(), task.id);
    addTaskMessage(task, by, summary, 'summary');
  });
}

/**
 * Record that a task entered `state` (from `from`, null when it was created) and keep its timing current: started_at is
 * the first time it became active, active_ms the time spent active so far (paused, waiting and scheduled stretches
 * excluded), active_since the start of the current active stretch, finished_at when it was done or dropped.
 */
export function noteTaskState(taskId: string, from: string | null, state: string, at = now()) {
  run('INSERT INTO task_states (task_id, from_state, state, at) VALUES (?,?,?,?)', taskId, from, state, at);
  applyTiming(taskId, from, state, at);
  // A finished task's telemetry row (telemetry.ts); reopened and finished again, it is recorded again.
  if (state === 'done' || state === 'dropped') recordTaskTelemetry(taskId);
}

function applyTiming(taskId: string, from: string | null, state: string, at: number) {
  // Any change of state settles a finished driver's review (taskwatch.ts).
  if (from !== state) run('UPDATE tasks SET review_since = NULL, review_agent = NULL, review_noted = 0 WHERE id = ?', taskId);
  if (from === 'active' && state !== 'active') {
    run('UPDATE tasks SET active_ms = active_ms + MAX(0, ? - COALESCE(active_since, ?)), active_since = NULL WHERE id = ?', at, at, taskId);
  }
  if (state === 'active' && from !== 'active') run('UPDATE tasks SET started_at = COALESCE(started_at, ?), active_since = ? WHERE id = ?', at, at, taskId);
  if (state === 'done' || state === 'dropped') run('UPDATE tasks SET finished_at = ? WHERE id = ?', at, taskId);
  else run('UPDATE tasks SET finished_at = NULL WHERE id = ?', taskId);
}

/** The state a label in a thread's state note names ("Scheduled" → scheduled). */
const STATE_BY_LABEL = Object.fromEntries(TASK_STATES.map((s) => [STATE_LABEL[s], s]));

/**
 * Tasks from before task_states existed: rebuild their state history from the state notes in their threads ("… created
 * this task as Active.", "… moved it from Scheduled to Active …") and derive their timing. Only tasks with no recorded
 * states are touched, so running it again changes nothing. Returns how many tasks it filled in.
 */
export function backfillTaskTiming(): number {
  const tasks = all("SELECT * FROM tasks WHERE kind = 'task' AND NOT EXISTS (SELECT 1 FROM task_states s WHERE s.task_id = tasks.id)");
  tx(() => {
    for (const t of tasks) {
      const steps: { from: string | null; state: string; at: number }[] = [];
      for (const m of all("SELECT body, created_at FROM task_messages WHERE task_id = ? AND kind = 'state' ORDER BY created_at, id", t.id)) {
        const made = /created this task as (\w+)\./.exec(m.body) ?? /^Became a task: .* in (\w+)\.$/.exec(m.body);
        const moved = /moved it from (\w+) to (\w+)/.exec(m.body);
        if (made && STATE_BY_LABEL[made[1]]) steps.push({ from: null, state: STATE_BY_LABEL[made[1]], at: m.created_at });
        else if (moved && STATE_BY_LABEL[moved[1]] && STATE_BY_LABEL[moved[2]]) steps.push({ from: STATE_BY_LABEL[moved[1]], state: STATE_BY_LABEL[moved[2]], at: m.created_at });
      }
      // Nothing to read (or the notes do not end where the task is): it entered its present state when last updated.
      const last = steps[steps.length - 1];
      if (!last || last.state !== t.state) steps.push({ from: last?.state ?? null, state: t.state, at: last ? Math.max(last.at, t.updated_at) : (t.became_task_at ?? t.created_at) });
      run('UPDATE tasks SET started_at = NULL, finished_at = NULL, active_ms = 0, active_since = NULL WHERE id = ?', t.id);
      for (const st of steps) {
        run('INSERT INTO task_states (task_id, from_state, state, at) VALUES (?,?,?,?)', t.id, st.from, st.state, st.at);
        applyTiming(t.id, st.from, st.state, st.at);
      }
    }
  });
  return tasks.length;
}

/** How long a task has been worked on: active time so far, including the current stretch. */
export function activeMs(t: Row, at = now()): number {
  return (t.active_ms ?? 0) + (t.active_since ? Math.max(0, at - t.active_since) : 0);
}

/** A task's work time for the page (work_ms, and work_since while it works now) and its time to ship once done. */
export function workView(t: Row): { work_ms: number | null; work_since: number | null; ship_ms: number | null; ship_text: string } {
  if (t.kind !== 'task' || !t.started_at) return { work_ms: null, work_since: null, ship_ms: null, ship_text: '' };
  const x = taskTimes(t);
  return { work_ms: x.workMs, work_since: x.workSince, ship_ms: x.shipMs, ship_text: shipText(x) };
}

/** "started 2:02 pm · running 37 min" / "took 1 h 12 min of work", for agents. Work time, never waiting on the user. */
export function timingText(t: Row): string {
  const at = (ts: number) => clockText(ts);
  const x = taskTimes(t);
  const work = durationText(x.workMs);
  if (t.state === 'done' && t.started_at) return `started ${at(t.started_at)}, took ${work} of work; ${shipText(x)}`;
  if (t.state === 'active' && t.started_at) return `started ${at(t.started_at)}, ${work} of work so far`;
  if (t.started_at) return `started ${at(t.started_at)}, ${work} of work so far`;
  return '';
}

export type Move = 'top' | 'bottom' | 'up' | 'down' | { before: string } | { after: string };

/** The queue: importance tier first, then position within the tier. One order for the user and the director. */
export const QUEUE_ORDER = 'ORDER BY importance DESC, position, created_at';
const LEVEL = ['', 'Minor', 'Low', 'Medium', 'High', 'Critical'];

/**
 * Reorder the queue, which is sorted by importance tier, then position. Up and
 * down swap with the nearest task in the same state, since that is the group
 * the user sees; top and bottom go to the top or bottom of the task's tier.
 * When the user moves a task past a tier boundary it takes that tier; either
 * way their placement is pinned (agents may not move it or change its level).
 * Agents stay within a tier: changing tier is set_importance's job.
 */
export function moveTask(task: Row, move: Move, actor: 'user' | 'agent' = 'agent'): string | null {
  if (actor === 'agent' && task.importance_pinned) {
    return `The user placed ${taskRef(task)} themselves, so its place and importance are pinned. If you think it should move, say so with your reason in its thread (task_post).`;
  }
  const list = all(`SELECT id, state, importance FROM tasks WHERE project_id = ? AND kind = 'task' ${QUEUE_ORDER}`, task.project_id);
  const from = list.findIndex((t) => t.id === task.id);
  const [me] = list.splice(from, 1);
  const tierStart = () => { const i = list.findIndex((t) => t.importance <= me.importance); return i < 0 ? list.length : i; };
  const tierEnd = () => { const i = list.findIndex((t) => t.importance < me.importance); return i < 0 ? list.length : i; };
  let to: number;
  if (move === 'top') to = tierStart();
  else if (move === 'bottom') to = tierEnd();
  else if (move === 'up' || move === 'down') {
    const same = list.map((t, i) => ({ t, i })).filter(({ t }) => t.state === me.state);
    const neighbour = move === 'up' ? same.filter(({ i }) => i < from).pop() : same.find(({ i }) => i >= from);
    if (!neighbour) return null;
    to = move === 'up' ? neighbour.i : neighbour.i + 1;
  } else {
    const ref = 'before' in move ? move.before : move.after;
    const i = list.findIndex((t) => t.id === ref);
    if (i < 0) return `No task ${ref} on this project.`;
    to = 'before' in move ? i : i + 1;
  }
  // The tier its new neighbours imply: below a lower-tier task it drops to that tier, above a higher one it rises.
  const prev = list[to - 1];
  const next = list[to];
  const tier = prev && prev.importance < me.importance ? prev.importance : next && next.importance > me.importance ? next.importance : me.importance;
  if (tier !== me.importance && actor === 'agent') {
    return `That would move ${taskRef(task)} into the ${LEVEL[tier]} tier. The queue is ordered by importance first; to change its tier, use set_importance with a reason.`;
  }
  list.splice(to, 0, me);
  tx(() => {
    list.forEach((t, i) => run('UPDATE tasks SET position = ? WHERE id = ?', i + 1, t.id));
    if (actor === 'user') {
      if (tier !== me.importance) applyImportance(task.project_id, 'task', getTask(task.id)!, tier, task.importance_reason ?? '', { author: 'user', name: 'You' });
      run('UPDATE tasks SET importance_pinned = 1 WHERE id = ?', task.id);
    }
    run('UPDATE tasks SET updated_at = ? WHERE id = ?', now(), task.id);
  });
  touchProject(task.project_id);
  return null;
}

// ---------- views ----------

export function previewRow(p: Row): Row {
  return withFeedback({ id: p.id, project_id: p.project_id, kind: p.kind, title: p.title, caption: p.caption, file: p.file, content: p.content, agent_id: p.agent_id, task_id: p.task_id, created_at: p.created_at });
}

/** When the agent of a task the watchdog marked Stuck went silent (watchdog.ts), or null. Read-only. */
function stuckSince(t: Row): number | null {
  if (t.kind !== 'task' || t.state !== 'active') return null;
  const r = get('SELECT silent_since, stuck_at FROM task_watch WHERE task_id = ?', t.id);
  return r?.stuck_at != null ? Number(r.silent_since ?? r.stuck_at) : null;
}

/** A task row with what the Overview shows about it. */
export function taskView(t: Row, drivers?: Map<string, Row | null>): Row {
  // A list shares its drivers (a builder drives many tasks): each is read once per list.
  // Keyed by driver and task: on a task it runs alongside, a driver shows that task's worklist, not its own task's.
  const driverOf = (id: string): Row | null => {
    const key = `${id}:${t.id}`;
    if (drivers?.has(key)) return drivers.get(key)!;
    const row = get('SELECT * FROM agents WHERE id = ?', id);
    const v = row ? driverView(row, t.id) : null;
    drivers?.set(key, v);
    return v;
  };
  const driver = t.driver_agent_id ? driverOf(t.driver_agent_id) : null;
  const doc = t.doc_id ? get('SELECT id, kind, title, status FROM docs WHERE id = ?', t.doc_id) : undefined;
  // Every goal or design the task implements: the main one (mirrored into doc_links) and any others.
  const docs = all("SELECT id, kind, title, status FROM docs WHERE id IN (SELECT doc_id FROM doc_links WHERE task_id = ? AND relation = 'implements')", t.id);
  const last = get("SELECT author, author_name, body, created_at FROM task_messages WHERE task_id = ? AND kind != 'state' ORDER BY id DESC LIMIT 1", t.id);
  const thumb = get('SELECT * FROM previews WHERE task_id = ? ORDER BY created_at DESC LIMIT 1', t.id);
  const needs = needsView(t.id);
  return {
    ...t,
    driver,
    doc: doc ?? null,
    docs,
    last: last ?? null,
    thumb: thumb ? previewRow(thumb) : null,
    ...needs,
    // What the task needs from the user shows only while the request carrying it is open: "waiting on you" is derived
    // from open requests, so the two never disagree.
    needs_from_user: t.needs_request_id && needs.requests.some((r) => r.id === t.needs_request_id) ? t.needs_from_user : null,
    attach_count: taskAttachmentCount(t.id),
    ...watchView(t),
    ...waitsView(t.id),
    ...linkedViews(t),
    // Its parts (taskparts.ts): "N parts" by the title when more than one.
    parts: Number(get('SELECT COUNT(*) AS n FROM task_parts WHERE task_id = ?', t.id)?.n ?? 0),
    // A discussion opened to find a task's Spec entry ("No Spec entry · Discuss", specdiscuss.ts): that task.
    about: t.about_task ? (get('SELECT id, title, state, kind FROM tasks WHERE id = ?', t.about_task) ?? null) : null,
    proposal: proposalSummary(t.id),
    pause: pauseView(t),
    holder: holderView(t),
    // Not running while the project winds down or is stopped, with nobody on it (projectmode.ts).
    held: taskHeld(t),
    // Its work tokens (new input and output, subagents' too), growing call by call; the context its calls re-sent apart,
    // and its first builder's starting size (usage.ts).
    tokens: workTotal(taskWork(t.id)),
    resent: taskResent(t.id),
    start_context: t.start_context ?? null,
    // Why the progress check flagged it, or null (progress.ts).
    check: checkLine(t),
    // Marked Stuck by the watchdog (watchdog.ts): when its agent went silent mid-turn, or null.
    stuck_since: stuckSince(t),
    // Work time (never time it waited on the user) and, once done, time to ship (worktime.ts).
    ...workView(t),
    // The reports it is for, and the task it was merged into (merge.ts).
    report_count: Number(get('SELECT COUNT(*) AS n FROM reports WHERE task_id = ?', t.id)?.n ?? 0),
    merged_into_title: t.merged_into ? (get('SELECT title FROM tasks WHERE id = ?', t.merged_into)?.title ?? null) : null,
  };
}


export function listTasks(projectId: string): Row[] {
  const drivers = new Map<string, Row | null>();
  return all(`SELECT * FROM tasks WHERE project_id = ? AND kind = 'task' ${QUEUE_ORDER}`, projectId).map((t) => taskView(t, drivers));
}

/**
 * Separate tasks made from a discussion (discussion_tasks), beyond the one it became in place:
 * `discussions` are the rows a task came from (a discussion, or a task that was one), `tasks` the
 * tasks made from this row.
 */
export function linkedViews(t: Row): { discussions: Row[]; tasks: Row[] } {
  return {
    tasks: all('SELECT t.id, t.title, t.state, t.kind FROM discussion_tasks l JOIN tasks t ON t.id = l.task_id WHERE l.discussion_id = ? ORDER BY l.created_at', t.id),
    discussions: all('SELECT d.id, d.title, d.state, d.kind FROM discussion_tasks l JOIN tasks d ON d.id = l.discussion_id WHERE l.task_id = ? ORDER BY l.created_at', t.id),
  };
}

/** Whether a row was a discussion before (part of) its history: a discussion, or a task that became one in place. */
export const hasDiscussionEra = (t: Row) => isDiscussion(t) || t.became_task_at != null;

/**
 * A paused task's pause: the thread line setTaskState wrote ("<who> moved it from Active to Paused: <why>"), shown with
 * Resume in its thread and in the project chat log. Null while it is not paused.
 */
export function pauseView(t: Row): { key: string; ts: number; text: string } | null {
  if (t.state !== 'paused') return null;
  const m = get(`SELECT id, body, created_at FROM task_messages WHERE task_id = ? AND kind = 'state' AND body LIKE ? ORDER BY id DESC LIMIT 1`, t.id, `% to ${STATE_LABEL.paused}%`);
  return m ? { key: `m${m.id}`, ts: m.created_at, text: m.body } : null;
}

/** The discussion-era part of a row's timeline: all of a discussion's, or a converted task's before it became one. */
export function discussionEra(t: Row): Row[] {
  if (isDiscussion(t)) return taskTimeline(t.id);
  if (t.became_task_at == null) return [];
  return taskTimeline(t.id).filter((i) => i.ts < t.became_task_at);
}

/** A thread item's place: oldest first by time, then by key in plain string order (the same in JS and in SQL). */
export type ThreadCursor = { ts: number; key: string };
/** Thread items per page of a task's history (GET /api/tasks/:id and its /timeline). */
export const THREAD_PAGE = 30;
/** Characters of one item's text sent with a page; the rest comes from GET /api/tasks/:id/item/:key. */
export const ITEM_TEXT_MAX = 8000;

const byPlace = (a: Row | { ts: number; key: string }, b: Row | { ts: number; key: string }) => a.ts - b.ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

type Source = { prefix: string; select: string; from: string; where: string; ts: string; col: string; id: string };

/**
 * The sources of a task's timeline, one query each. `ts` and `id` are SQL expressions (`col`: the ts column's name in a
 * row); an item's key is `prefix` and its id. Paged, each source returns its newest rows before the cursor (ORDER BY
 * ts DESC, key DESC LIMIT n), so a page is the newest n of the merged lists.
 */
const SOURCES: Source[] = [
  { prefix: 'm', select: 'm.*', from: 'task_messages m', where: 'm.task_id = ?', ts: 'm.created_at', col: 'created_at', id: 'm.id' },
  // Requests to the user (questions, permissions, team changes). Held ones (filed this turn, requests.ts) are not shown
  // yet; a withdrawn one shows with its reason.
  { prefix: 'q', select: 'i.*, ag.name AS agent_name', from: 'inbox i LEFT JOIN agents ag ON ag.id = i.agent_id', where: "i.task_id = ? AND i.status != 'held'", ts: 'i.created_at', col: 'created_at', id: 'i.id' },
  // A question's answer is also the user's turn in the conversation, so it shows as their message; a withdrawn one has none.
  { prefix: 'a', select: 'i.*', from: 'inbox i', where: "i.task_id = ? AND i.status NOT IN ('held', 'withdrawn') AND i.answered_at IS NOT NULL AND i.answered_at != 0 AND i.kind IN ('question', 'action')", ts: 'i.answered_at', col: 'answered_at', id: 'i.id' },
  { prefix: 'c', select: 'c.*, ag.name AS asker_name, mg.name AS manager_name', from: 'consults c LEFT JOIN agents ag ON ag.id = c.asker_id LEFT JOIN agents mg ON mg.id = c.manager_id', where: 'c.task_id = ?', ts: 'c.created_at', col: 'created_at', id: 'c.id' },
  { prefix: 'p', select: 'p.*', from: 'previews p', where: 'p.task_id = ?', ts: 'p.created_at', col: 'created_at', id: 'p.id' },
  { prefix: 'j', select: 'j.*, ag.name AS agent_name', from: 'journal j LEFT JOIN agents ag ON ag.id = j.agent_id', where: 'j.task_id = ?', ts: 'j.ts', col: 'ts', id: 'j.id' },
];

/** A source's paged query: its rows before a cursor, newest first. Written as a range on ts so a (task_id, ts) index bounds it. */
const pagedSql = (s: Source) => `SELECT ${s.select} FROM ${s.from} WHERE ${s.where} AND ${s.ts} <= ? AND (${s.ts} < ? OR '${s.prefix}' || ${s.id} < ?) ORDER BY ${s.ts} DESC, '${s.prefix}' || ${s.id} DESC LIMIT ?`;
const newestSql = (s: Source) => `SELECT ${s.select} FROM ${s.from} WHERE ${s.where} ORDER BY ${s.ts} DESC, '${s.prefix}' || ${s.id} DESC LIMIT ?`;

/** The paged queries, for EXPLAIN QUERY PLAN in tests. */
export const threadPageSql = () => SOURCES.flatMap((s) => [pagedSql(s), newestSql(s)]);

/** One source's rows: all of them, its newest `limit` (before `before`), or the one with id `id`. */
function sourceRows(s: Source, taskId: string, opts: { before?: ThreadCursor | null; limit?: number; id?: string } = {}): Row[] {
  if (opts.id != null) return all(`SELECT ${s.select} FROM ${s.from} WHERE ${s.where} AND ${s.id} = ?`, taskId, s.prefix === 'm' || s.prefix === 'j' ? Number(opts.id) : opts.id);
  if (opts.limit == null) return all(`SELECT ${s.select} FROM ${s.from} WHERE ${s.where}`, taskId);
  const b = opts.before;
  return b ? all(pagedSql(s), taskId, b.ts, b.ts, b.key, opts.limit) : all(newestSql(s), taskId, opts.limit);
}

/** Attachments of many owners of one kind in one query, by owner id. */
function attachmentsOf(kind: string, ids: string[]): Map<string, Row[]> {
  const map = new Map<string, Row[]>();
  if (!ids.length) return map;
  for (const a of all(`SELECT * FROM attachments WHERE owner_kind = ? AND owner_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, id`, kind, ...ids)) {
    map.set(a.owner_id, [...(map.get(a.owner_id) ?? []), attachmentView(a)]);
  }
  return map;
}

/** Thread items from each source's rows, oldest first, with their attachments read once for all of them. */
function buildItems(taskId: string, rows: Map<string, Row[]>): Row[] {
  const items: Row[] = [];
  const msgs = rows.get('m') ?? [];
  const files = attachmentsOf('message', msgs.map((m) => String(m.id)));
  const eventFiles = attachmentsOf('event', msgs.filter((m) => m.event_id != null).map((m) => String(m.event_id)));
  const answerFiles = attachmentsOf('inbox', (rows.get('a') ?? []).map((i) => String(i.id)));
  // A proposed conclusion shows its Conclude button only while the discussion is open.
  const open = msgs.some((m) => m.conclude) && !!get("SELECT 1 AS x FROM tasks WHERE id = ? AND kind = 'discussion' AND state = 'open'", taskId);
  for (const m of msgs) {
    items.push({ key: `m${m.id}`, ts: m.created_at, type: m.kind, author: m.author, name: m.author_name, body: m.body, filed: m.event_id != null, interject: !!m.interject, conclude: open && m.conclude ? { task: taskId, message: m.id } : undefined, attachments: files.get(String(m.id)) ?? (m.event_id != null ? (eventFiles.get(String(m.event_id)) ?? []) : []) });
  }
  for (const i of rows.get('q') ?? []) items.push({ key: `q${i.id}`, ts: i.created_at, type: 'question', inbox_id: i.id, request: inboxView(i) });
  for (const i of rows.get('a') ?? []) items.push({ key: `a${i.id}`, ts: i.answered_at, type: 'answer', title: i.title, status: i.status, body: i.answer, attachments: answerFiles.get(String(i.id)) ?? [] });
  // Questions and review requests between agents working on it (consults.ts), each as one row with its answer.
  for (const c of rows.get('c') ?? []) {
    items.push({
      key: `c${c.id}`, ts: c.created_at, type: 'consult', kind: c.kind, asker: c.asker_name ?? 'An agent', manager: c.manager_name ?? 'its manager',
      question: c.question, status: c.status, answer: c.answer, verdict: c.verdict, answered_at: c.answered_at,
    });
  }
  for (const p of rows.get('p') ?? []) items.push({ key: `p${p.id}`, ts: p.created_at, type: 'preview', preview: previewRow(p) });
  for (const j of rows.get('j') ?? []) items.push({ key: `j${j.id}`, ts: j.ts, type: 'journal', kind: j.kind, title: j.title, body: j.body, name: j.agent_name ?? 'You' });
  return items.sort(byPlace);
}

/**
 * Everything about a task in time order: thread messages, state changes and
 * status summaries, questions and their answers, agents' questions to their managers,
 * previews and journal entries.
 */
export function taskTimeline(taskId: string): Row[] {
  return buildItems(taskId, new Map(SOURCES.map((s) => [s.prefix, sourceRows(s, taskId)])));
}

/** How many items a task's whole timeline has, from counts (one per source). */
export function timelineTotal(taskId: string): number {
  return SOURCES.reduce((n, s) => n + Number(get(`SELECT COUNT(*) AS n FROM ${s.from} WHERE ${s.where}`, taskId)?.n ?? 0), 0);
}

/** An item with its long text cut to ITEM_TEXT_MAX, marked `truncated`, with `full`: where the whole item is. */
export function clipItem(taskId: string, i: Row): Row {
  const long = ['body', 'question', 'answer'].filter((f) => typeof i[f] === 'string' && i[f].length > ITEM_TEXT_MAX);
  if (!long.length) return i;
  const out: Row = { ...i, truncated: true, full: `/api/tasks/${taskId}/item/${encodeURIComponent(i.key)}` };
  for (const f of long) out[f] = i[f].slice(0, ITEM_TEXT_MAX);
  return out;
}

/**
 * A page of a task's timeline, oldest first: the newest `limit` items before `before` (or the newest of all), long
 * texts clipped. `cursor` is the oldest returned item's place, or null when nothing older exists; `total` counts all.
 * Cursors are places, not offsets, so items added while the user pages never shift the older pages.
 */
export function timelinePage(taskId: string, before: ThreadCursor | null = null, limit = THREAD_PAGE): { items: Row[]; cursor: ThreadCursor | null; total: number } {
  limit = Math.max(1, Math.min(200, Math.floor(limit) || THREAD_PAGE));
  const page = pageRows(SOURCES, taskId, before, limit);
  return { items: buildItems(taskId, page.rows).map((i) => clipItem(taskId, i)), cursor: page.cursor, total: timelineTotal(taskId) };
}

/** The rows of a page of the given sources, by source, and the cursor past its oldest (null when nothing is older). */
function pageRows(sources: Source[], taskId: string, before: ThreadCursor | null, limit: number): { rows: Map<string, Row[]>; cursor: ThreadCursor | null; newest: ThreadCursor | null } {
  // One more than a page from each source, to know whether anything older is left.
  const merged = sources.flatMap((s) => sourceRows(s, taskId, { before, limit: limit + 1 }).map((r) => ({ prefix: s.prefix, r, ts: Number(r[s.col]), key: `${s.prefix}${r.id}` })));
  merged.sort(byPlace);
  const keep = merged.slice(-limit);
  const place = (k: (typeof keep)[number] | undefined) => (k ? { ts: k.ts, key: k.key } : null);
  return {
    rows: new Map(sources.map((s) => [s.prefix, keep.filter((k) => k.prefix === s.prefix).map((k) => k.r)])),
    cursor: merged.length > limit ? place(keep[0]) : null,
    newest: place(keep[keep.length - 1]),
  };
}

/** One whole item of a task's timeline by its key ("m12", "q<request id>"), or null. */
export function timelineItem(taskId: string, key: string): Row | null {
  const s = SOURCES.find((x) => x.prefix === key.charAt(0));
  if (!s || key.length < 2) return null;
  const rows = sourceRows(s, taskId, { id: key.slice(1) });
  return rows.length ? (buildItems(taskId, new Map([[s.prefix, rows]])).find((i) => i.key === key) ?? null) : null;
}

/** A cursor as text for a URL ("<ts>.<key>"), and back; null when absent or malformed. */
export const cursorText = (c: ThreadCursor | null) => (c ? `${c.ts}.${c.key}` : null);
export function parseCursor(v: unknown): ThreadCursor | null {
  const m = typeof v === 'string' ? /^(-?\d+)\.(.+)$/.exec(v) : null;
  return m ? { ts: Number(m[1]), key: m[2] } : null;
}

/**
 * The newest notable changes of a whole timeline since `since`, without reading all of it: pages newest first until
 * `limit` are found or the items are older than `since`. A review's change is when it was answered, not asked, so
 * consults (few per task) are read whole.
 */
export function recentTaskChanges(taskId: string, since = 0, limit = 6): Change[] {
  const consults = SOURCES.find((s) => s.prefix === 'c')!;
  const found = recentChanges(buildItems(taskId, new Map([['c', sourceRows(consults, taskId)]])), since, limit);
  const rest = SOURCES.filter((s) => s !== consults);
  let before: ThreadCursor | null = null;
  let others = 0;
  for (;;) {
    const { rows, cursor } = pageRows(rest, taskId, before, THREAD_PAGE);
    const page = buildItems(taskId, rows);
    const got = recentChanges(page, since, limit);
    found.push(...got);
    others += got.length;
    if (!cursor || !page.length || others >= limit || page[0].ts < since) break;
    before = cursor;
  }
  return found.sort((a, b) => b.ts - a.ts).slice(0, limit);
}

/**
 * A task as its page shows it. `timeline` is the newest page of its history (`limit` items, THREAD_PAGE by default),
 * with `timeline_total` (all its items) and `timeline_cursor` (the place before which GET /api/tasks/:id/timeline reads
 * older ones; null when there are none). `changes` is over the whole history. `version` changes whenever the history
 * or the task row does.
 */
export function taskDetail(taskId: string, limit = THREAD_PAGE) {
  let t = getTask(taskId);
  if (!t) return null;
  // A task merged into another (merge.ts): its link opens the kept task, where its history shows folded.
  for (let i = 0; i < 8 && t.merged_into; i++) t = getTask(t.merged_into) ?? t;
  // Only what belongs to this task (task_aeff7900b5): an agent whose current task is another (a builder running this
  // one alongside) shows this task's worklist and status line, and nothing of its own task's line, progress or tool.
  const agents = all('SELECT * FROM agents WHERE task_id = ? OR id = ? ORDER BY created_at', t.id, t.driver_agent_id ?? '').map((a): Row => {
    const v = agentView(a);
    if (a.task_id === t.id) return { ...v, on_task: true, current_tool: v.status === 'working' ? currentTool(a.id, t.id) : null };
    // Its line for this task (report_status task, or a subagent's final report on it: agent_task_status).
    const checklist = getChecklist(a.id, t.id);
    const line = alongsideLine(a.id, t.id);
    return { ...v, on_task: false, status_line: line.status_line, progress: progressOn(t.id, checklist, line.progress), checklist, current_tool: null };
  });
  // A task made separately from a discussion shows that discussion inline, read-only, from the origin row.
  const origins = isDiscussion(t)
    ? []
    : linkedViews(t).discussions.map((o) => {
        const row = getTask(o.id)!;
        return { id: row.id, title: row.title, kind: row.kind, state: row.state, timeline: discussionEra(row) };
      })
      .concat(
        // Tasks merged into this one: each one's whole history, as a folded part of this one's.
        all('SELECT * FROM tasks WHERE merged_into = ? ORDER BY created_at', t.id).map((m) => ({ id: m.id, title: m.title, kind: m.kind, state: m.state, timeline: taskTimeline(m.id), merged: true })),
      );
  const page = timelinePage(t.id, null, limit);
  return {
    task: taskView(t), agents, proposal: proposalView(t.id), review: reviewView(t.id),
    timeline: page.items, timeline_total: page.total, timeline_cursor: cursorText(page.cursor),
    version: timelineVersion(t, page.total),
    origins: origins.map((o) => ({ ...o, timeline: o.timeline.map((i: Row) => clipItem(o.id, i)) })),
    changes: recentTaskChanges(t.id, t.became_task_at ?? 0), discoveries: taskDiscoveries(t.id),
    // An open discussion whose director proposed a conclusion anywhere in its thread (its Conclude in the header).
    conclusion_proposed: t.kind === 'discussion' && t.state === 'open' && !!get('SELECT 1 AS x FROM task_messages WHERE task_id = ? AND conclude = 1 LIMIT 1', t.id),
  };
}

/**
 * A thread's version, the same on every page of it: its newest item, its count and the task row's last change
 * ("<key>@<ts>.<total>.<updated_at>"). `t`: the task row; `total`: timelineTotal.
 */
export function timelineVersion(t: Row, total: number): string {
  const top = pageRows(SOURCES, t.id, null, 1).newest;
  return `${top ? `${top.key}@${top.ts}` : '-'}.${total}.${t.updated_at}`;
}

/** One line in a task's "What changed": `key` is the history entry it jumps to. */
export type Change = { key: string; ts: number; kind: string; text: string };

const firstLine = (s: string, max = 160) => {
  const line = String(s ?? '').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * What counts as a notable change on a task, the one place to tune it: state and importance changes and other
 * Helm rows, Spec changes and proposed edits, decisions and milestones in the journal, new previews, requests to
 * the user and their answers, the user's interjections and managers' review verdicts. Routine chatter is left
 * out: ordinary thread messages, status summaries (shown on their own), status and note journal entries, and
 * agents' questions to their managers, and the "created this task" line.
 */
export function notableChange(i: Row): Change | null {
  const c = (kind: string, text: string, ts = i.ts, key = i.key): Change => ({ key, ts, kind, text: firstLine(text) });
  switch (i.type) {
    case 'state':
      // "X created this task as …" is always the oldest line and says nothing new.
      if (/ created this (task|discussion)/.test(i.body)) return null;
      return c(/importance/.test(i.body) ? 'importance' : 'state', i.body);
    case 'change':
      return c('spec', 'Changed the Spec');
    case 'proposal':
      return c('spec', 'Proposed an edit to the Spec');
    case 'recipe':
      return c('spec', 'Proposed a release recipe');
    case 'consolidate':
      return c('spec', 'Proposed consolidating tasks');
    case 'findings':
      return c('spec', 'Posted Spec review findings');
    case 'entries':
      return c('spec', 'Proposed new Spec entries');
    case 'message':
      return i.author === 'user' && i.interject ? c('interject', `You interjected: ${i.body}`) : null;
    case 'journal':
      return i.kind === 'decision' || i.kind === 'milestone' ? c(i.kind, `${i.kind === 'decision' ? 'Decision' : 'Milestone'}: ${i.title}`) : null;
    case 'preview':
      return c('preview', `New preview: ${i.preview.title}`);
    case 'question':
      return c('question', `${i.request?.agent_name ?? 'An agent'} asked you: ${i.request?.line || i.request?.title || 'a question'}`);
    case 'answer':
      return c('answer', `You ${i.status === 'dismissed' ? 'dismissed' : 'answered'}: ${i.title}`);
    case 'consult':
      if (i.kind !== 'review' || i.status !== 'answered' || !i.answered_at) return null;
      return c('review', `${i.manager} reviewed ${i.asker}'s work: ${i.verdict === 'accepted' ? 'accepted' : i.verdict === 'changes_needed' ? 'changes needed' : 'answered'}`, i.answered_at);
    default:
      return null;
  }
}

/** The newest notable changes since `since` (when a discussion became this task), newest first. */
export function recentChanges(timeline: Row[], since = 0, limit = 6): Change[] {
  return timeline
    .filter((i) => i.ts >= since)
    .map(notableChange)
    .filter((x): x is Change => !!x)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);
}

/** Tasks per page of list_tasks. */
export const TASKS_PAGE = 25;
const CLOSED_STATES = ['done', 'dropped'];

/**
 * Plain-text list of tasks for agents. By default only open ones (not done, dropped or merged), each with the lines
 * that need action; `all` adds closed ones, one line each. Paged (TASKS_PAGE a page), so it stays short however
 * long the project's history is.
 */
export function renderTasks(projectId: string, opts: { all?: boolean; page?: number; state?: string[]; driver?: string; waits?: Map<string, { line: string }> } = {}): string {
  const every = listTasks(projectId);
  const states = opts.state?.length ? opts.state : null;
  // Naming done or dropped in `state` lists them without `all`.
  const wantClosed = opts.all || !!states?.some((s) => CLOSED_STATES.includes(s));
  let tasks = wantClosed ? every : every.filter((t) => !t.merged_into && !CLOSED_STATES.includes(t.state));
  const closed = every.length - tasks.length;
  const filtered = !!(states || opts.driver);
  if (states) tasks = tasks.filter((t) => states.includes(t.state));
  if (opts.driver) tasks = tasks.filter((t) => t.driver?.id === opts.driver);
  if (!tasks.length && filtered) return 'No tasks match the filters (state, driver). find searches by words.';
  if (!tasks.length) return every.length ? `No open tasks. all: true lists the ${closed} done or dropped.` : 'No tasks yet.';
  const pages = Math.ceil(tasks.length / TASKS_PAGE);
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1)), pages);
  const from = (page - 1) * TASKS_PAGE;
  const lines = tasks.slice(from, from + TASKS_PAGE).map((t, i) => {
    const level = ['', 'Minor', 'Low', 'Medium', 'High', 'Critical'][t.importance] ?? '';
    const head = `${from + i + 1}. [${t.merged_into ? `merged into [[${t.merged_into}]]` : t.state}] ${t.title} ([[${t.id}]]${level && t.kind !== 'discussion' ? `, importance ${level}${t.importance_pinned ? ' pinned by the user' : ''}` : ''})`;
    // Closed tasks: the one line.
    if (t.merged_into || CLOSED_STATES.includes(t.state)) return head;
    const bits = [head];
    if (t.importance_reason && t.importance >= 4) bits.push(`   why ${level}: ${t.importance_reason}`);
    const timing = timingText(t);
    if (timing) bits.push(`   timing: ${timing}`);
    if (t.origin === 'away') bits.push(`   found while the user was away: ${t.origin_note}`);
    if (t.driver) bits.push(`   driver: ${t.driver.name} (${t.driver.status})`);
    const wait = opts.waits?.get(t.id);
    if (wait) bits.push(`   waits: ${wait.line}`);
    if (t.doc) bits.push(`   implements: ${t.doc.title} [[${t.doc.id}]]`);
    if (t.report_count) bits.push(`   from ${t.report_count} report(s)`);
    if (t.status_summary) bits.push(`   status: ${t.status_summary.replace(/\s+/g, ' ').slice(0, 200)}`);
    if (t.awaiting_review) bits.push(`   ${t.review_agent} finished it and it is still Active: settle it (done with a status summary, or send it back)`);
    else if (t.stuck_since) bits.push(`   stuck: its agent is mid-turn and silent since ${clockText(t.stuck_since)}, still after Helm poked it`);
    else if (t.stalled) bits.push('   stalled: nobody is working on it');
    if (t.needs_response) bits.push(`   needs response: ${t.needs_response} open request(s) to the user`);
    const proposal = renderProposal(t.id);
    if (proposal) bits.push(proposal.replace(/^/gm, '   '));
    return bits.join('\n');
  });
  const notes = [
    pages > 1 ? `Page ${page} of ${pages}${page < pages ? `; page: ${page + 1} for the next` : ''}.` : '',
    !wantClosed && closed ? `${closed} done or dropped not listed (all: true lists them).` : '',
  ].filter(Boolean);
  return lines.join('\n') + (notes.length ? `\n\n${notes.join(' ')}` : '');
}

